/**
 * Етап 8 (S8-1A): демо-симулятор чату (docs/stage8-design.md §11) — PGlite (і PostgreSQL з TEST_DATABASE_URL):
 * транспорт у messenger_sim_messages (номери повідомлень у межах чату, редагування, видалення, відповіді на кнопку,
 * правило розміру документів), лише адреси "sim-…", simulateInbound (той самий конвеєр ядра, код прив'язки замасковано,
 * лише демо), відкладене важке читання з документом через симулятор, список і очищення чату. Дані вигадані.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { messengerConfirmations, messengerLinkCodes, messengerSimMessages } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { startDeferredAction } from "~/modules/messenger/confirm.server";
import type { CoreDeps } from "~/modules/messenger/core.server";
import { createLinkCode } from "~/modules/messenger/links.server";
import { esc } from "~/modules/messenger/render";
import { listSimMessages, resetSimChat, simulateInbound } from "~/modules/messenger/simulator/chat.server";
import { SIM_DOCUMENT_INLINE_MAX_BYTES, SimulatorTransport, isSimulatorAddress } from "~/modules/messenger/simulator/transport.server";
import type { ActionDefinition, OutAction } from "~/modules/messenger/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, OWNER_IDS, SENDER, ev, useAction, useScreen } from "./helpers";

const payloadOf = (row: { payload: unknown }) => row.payload as Record<string, unknown>;

const sizePayload = z.object({ size: z.number().int().min(0).max(5_000_000) }).strict();
const DOC_ACTION: ActionDefinition<{ size: number }> = {
  name: "sim.doc",
  permissions: ["orders.view"],
  async: true,
  confirm: false,
  parse: (p) => sizePayload.parse(p),
  execute: async (req) => ({
    html: esc("documents ready"),
    outcome: "ok",
    code: "sent",
    extra: [{ kind: "document", file: { name: "fictional-labels.pdf", contentType: "application/pdf", bytes: new Uint8Array(req.payload.size).fill(7) }, caption: "labels", protect: true }],
  }),
};

describe("messenger simulator", () => {
  let env: TestEnv;
  let deps: CoreDeps;
  beforeAll(async () => {
    env = await createTestEnv();
    deps = { ctx: env.ctx(SYSTEM_ACTOR), transport: new SimulatorTransport(env.handle.db), ownerIds: OWNER_IDS };
    useAction(DOC_ACTION);
    useScreen({
      ns: "zs",
      requiredAny: ["orders.view"],
      verbs: { doc: async (req, args) => startDeferredAction(req, { action: "sim.doc", payload: { size: Number(args[0]) }, progressHtml: esc("Preparing…") }) },
    });
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("messages get increasing ids per chat; answers with text are stored; typing and empty answers are not", async () => {
    const t = new SimulatorTransport(env.handle.db);
    const actions: OutAction[] = [
      { kind: "message", html: "<b>one</b>", buttons: [[{ text: "A", callback: "m:m" }]] },
      { kind: "message", html: "two", protect: true, replyKeyboard: { rows: [["x"]] } },
      { kind: "answer", callbackId: "c1" },
      { kind: "answer", callbackId: "c2", text: "toast", alert: true },
      { kind: "typing", action: "typing" },
    ];
    expect(await t.deliver("sim-test-1", actions)).toEqual([1, 2, null, null, null]);
    expect(await t.deliver("sim-test-2", [{ kind: "message", html: "other chat" }])).toEqual([1]);
    expect(await t.deliver("sim-test-1", [{ kind: "message", html: "three" }])).toEqual([4]);
    const rows = await listSimMessages(env.handle.db, "sim-test-1");
    expect(rows.map((r) => [r.messageId, r.direction, payloadOf(r).kind])).toEqual([
      [1, "out", "message"],
      [2, "out", "message"],
      [3, "out", "answer"],
      [4, "out", "message"],
    ]);
    expect(payloadOf(rows[0]!)).toMatchObject({ html: "<b>one</b>", buttons: [[{ text: "A", callback: "m:m" }]], protect: false });
    expect(payloadOf(rows[1]!)).toMatchObject({ protect: true, replyKeyboard: { rows: [["x"]] } });
    expect(payloadOf(rows[2]!)).toEqual({ kind: "answer", text: "toast", alert: true });
    const after = await listSimMessages(env.handle.db, "sim-test-1", { afterId: rows[1]!.id });
    expect(after.map((r) => r.messageId)).toEqual([3, 4]);
  });

  it("edit replaces the text and the buttons (none → keyboard gone); delete marks the row AND blanks its content (B8); a deleted message is not edited", async () => {
    const t = new SimulatorTransport(env.handle.db);
    await t.deliver("sim-test-3", [
      { kind: "message", html: "before", buttons: [[{ text: "B", callback: "m:m" }]] },
      { kind: "message", html: "Fictional Street 1, +49 000 0000", protect: true, buttons: [[{ text: "🙈 Приховати", callback: "m:hide" }]] },
    ]);
    await t.deliver("sim-test-3", [{ kind: "edit", messageId: 1, html: "after" }]);
    let [first, second] = await listSimMessages(env.handle.db, "sim-test-3");
    expect(payloadOf(first!)).toMatchObject({ html: "after", buttons: [] });
    expect(first!.editedAt).not.toBeNull();
    await t.deliver("sim-test-3", [{ kind: "delete", messageId: 2, fallbackHtml: "🙈 Приховано." }, { kind: "edit", messageId: 2, html: "ghost" }, { kind: "edit", messageId: 99, html: "none" }]);
    [first, second] = await listSimMessages(env.handle.db, "sim-test-3");
    expect(second!.deletedAt).not.toBeNull();
    // Вміст стерто (у демо-базі не лишається прихованих даних); вид, захист і кнопки — як були (для подання чату).
    expect(payloadOf(second!)).toMatchObject({ kind: "message", html: "", protect: true, buttons: [[{ text: "🙈 Приховати", callback: "m:hide" }]] });
    expect(JSON.stringify(second!.payload)).not.toContain("Fictional Street");
    // Повторне видалення того самого — нічого (рядок уже видалено).
    const deletedAt = second!.deletedAt!.getTime();
    await t.deliver("sim-test-3", [{ kind: "delete", messageId: 2 }]);
    expect((await listSimMessages(env.handle.db, "sim-test-3"))[1]!.deletedAt!.getTime()).toBe(deletedAt);
  });

  it("deleting a document blanks its caption and the stored base64 (B8): nothing hidden stays downloadable", async () => {
    const t = new SimulatorTransport(env.handle.db);
    const [id] = await t.deliver("sim-test-5", [
      { kind: "document", file: { name: "fictional-invoice.pdf", contentType: "application/pdf", bytes: new Uint8Array(64).fill(9) }, caption: "Інвойс #1001 · Fictional Name", protect: true, buttons: [[{ text: "🙈 Приховати", callback: "m:hide" }]] },
    ]);
    await t.deliver("sim-test-5", [{ kind: "delete", messageId: id! }]);
    const [row] = await listSimMessages(env.handle.db, "sim-test-5");
    expect(row!.deletedAt).not.toBeNull();
    expect(payloadOf(row!)).toMatchObject({ kind: "document", caption: null, data: null, protect: true });
    expect(JSON.stringify(row!.payload)).not.toContain("Fictional Name");
  });

  it("documents ≤ 2 MB are stored as base64; larger ones only as a «too_large» descriptor", async () => {
    const t = new SimulatorTransport(env.handle.db);
    const small = new Uint8Array(1234).fill(1);
    const big = new Uint8Array(SIM_DOCUMENT_INLINE_MAX_BYTES + 1);
    await t.deliver("sim-test-4", [
      { kind: "document", file: { name: "small.pdf", contentType: "application/pdf", bytes: small }, caption: "s", protect: true },
      { kind: "document", file: { name: "edge.pdf", contentType: "application/pdf", bytes: new Uint8Array(SIM_DOCUMENT_INLINE_MAX_BYTES) } },
      { kind: "document", file: { name: "big.pdf", contentType: "application/pdf", bytes: big } },
    ]);
    const [a, b, c] = await listSimMessages(env.handle.db, "sim-test-4");
    expect(payloadOf(a!)).toMatchObject({ kind: "document", name: "small.pdf", size: 1234, status: "stored", caption: "s", protect: true });
    expect(Buffer.from(String(payloadOf(a!).data), "base64")).toEqual(Buffer.from(small));
    expect(payloadOf(b!)).toMatchObject({ status: "stored", size: SIM_DOCUMENT_INLINE_MAX_BYTES });
    expect(payloadOf(c!)).toMatchObject({ name: "big.pdf", size: SIM_DOCUMENT_INLINE_MAX_BYTES + 1, status: "too_large", data: null });
  });

  it("only simulator addresses: a Telegram chat id is refused (nothing written)", async () => {
    const t = new SimulatorTransport(env.handle.db);
    expect(isSimulatorAddress("sim-owner-1")).toBe(true);
    for (const bad of ["700000001", "sim-", "sim-UPPER", "sim-a_b", `sim-${"x".repeat(41)}`]) {
      expect(isSimulatorAddress(bad), bad).toBe(false);
      await expect(t.deliver(bad, [{ kind: "message", html: "x" }])).rejects.toThrow();
    }
    expect(await listSimMessages(env.handle.db, "700000001")).toEqual([]);
  });

  it("simulateInbound: the inbound message is recorded (link code masked) and the same core pipeline answers; demo only", async () => {
    const chat = "sim-owner-1";
    const { code } = await createLinkCode({ ...deps.ctx, actor: DEMO_OWNER });
    const r = await simulateInbound(deps, chat, SENDER, ev.start(code));
    expect(r.outcome).toBe("ok");
    const rows = await listSimMessages(env.handle.db, chat);
    expect(rows[0]).toMatchObject({ direction: "in", messageId: 1 });
    expect(payloadOf(rows[0]!)).toEqual({ kind: "start", text: "/start •••" });
    expect(rows[1]).toMatchObject({ direction: "out", messageId: 2 });
    expect(String(payloadOf(rows[1]!).html)).toContain("Telegram прив'язано");
    expect(JSON.stringify(await env.handle.db.select().from(messengerSimMessages))).not.toContain(code);
    expect((await env.handle.db.select().from(messengerLinkCodes)).some((c) => c.usedAt !== null)).toBe(true);

    await simulateInbound(deps, chat, SENDER, ev.text("hello"));
    const texts = (await listSimMessages(env.handle.db, chat)).map((m) => payloadOf(m));
    expect(texts.at(-2)).toEqual({ kind: "text", text: "hello" });
    await expect(simulateInbound({ ...deps, ctx: { ...deps.ctx, mode: "production" } }, chat, SENDER, ev.text("x"))).rejects.toThrow(/demo only/);
    await expect(simulateInbound(deps, "700000001", SENDER, ev.text("x"))).rejects.toThrow();
  });

  it("deferred heavy read in demo through the simulator: progress message → edited with the result → the PDF is stored", async () => {
    const chat = "sim-owner-1";
    const before = (await listSimMessages(env.handle.db, chat)).length;
    const r = await simulateInbound(deps, chat, SENDER, ev.callback("zs:doc:4096", 1));
    expect(r.outcome).toBe("ok");
    expect(r.actions.map((a) => a.kind)).toEqual(["answer", "message", "edit", "document"]);
    const rows = (await listSimMessages(env.handle.db, chat)).slice(before);
    // in (натискання) → хід (відредаговано результатом) → документ.
    expect(rows.map((m) => [m.direction, payloadOf(m).kind])).toEqual([
      ["in", "callback"],
      ["out", "message"],
      ["out", "document"],
    ]);
    expect(payloadOf(rows[1]!)).toMatchObject({ html: "documents ready" });
    expect(rows[1]!.editedAt).not.toBeNull();
    expect(payloadOf(rows[2]!)).toMatchObject({ name: "fictional-labels.pdf", size: 4096, status: "stored", protect: true });
    expect(Buffer.from(String(payloadOf(rows[2]!).data), "base64").length).toBe(4096);
    const [confirmation] = await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.action, "sim.doc"));
    expect(confirmation).toMatchObject({ status: "done", resultCode: "sent", messageId: rows[1]!.messageId });
  });

  it("resetSimChat clears only that chat", async () => {
    const t = new SimulatorTransport(env.handle.db);
    await t.deliver("sim-test-9", [{ kind: "message", html: "x" }]);
    const n = await resetSimChat(env.handle.db, "sim-test-9");
    expect(n).toBe(1);
    expect(await listSimMessages(env.handle.db, "sim-test-9")).toEqual([]);
    expect((await listSimMessages(env.handle.db, "sim-owner-1")).length).toBeGreaterThan(0);
    expect(await resetSimChat(env.handle.db, "700000001")).toBe(0);
    // Номери нового чату — знову з 1.
    expect(await t.deliver("sim-test-9", [{ kind: "message", html: "y" }])).toEqual([1]);
  });
});
