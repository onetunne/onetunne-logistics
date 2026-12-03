/**
 * Етап 8 (S8-1A): серверні підтвердження дій і відкладені важкі читання (docs/stage8-design.md §5.4) — PGlite (і
 * PostgreSQL з TEST_DATABASE_URL). Дії — вигадані тестові (лічильник виконань), реальних сервісів не викликають:
 * рядок підтвердження (SHA-256, строк, прив'язка), «Підтвердити» виконує рівно раз і редагує повідомлення, «Скасувати»,
 * строк, чужий чат / чужий актор, знятий дозвіл між переглядом і натисканням, ownerOnly, async у демо (одразу) і в
 * робочому режимі (завдання messenger.action), помилки дії, підроблений payload, confirm: false ↔ cf:y, відкладене читання
 * з документом у робочому режимі, повторні перевірки під час виконання завдання, завдання без транспорту й «мертве».
 */
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { jobs, messengerConfirmations, messengerJournal } from "~/db/schema";
import { DomainError } from "~/lib/errors";
import type { JobRow } from "~/modules/jobs/queue.server";
import { confirmationReply, DEFERRED_JOB_DELAY_MS, startDeferredAction } from "~/modules/messenger/confirm.server";
import { processInbound, type CoreDeps } from "~/modules/messenger/core.server";
import { MESSENGER_LIMITS } from "~/modules/messenger/constants";
import { createMessengerJobHandlers, MESSENGER_JOB } from "~/modules/messenger/jobs.server";
import { CLEARED_PAYLOAD_SHA256 } from "~/modules/messenger/journal.server";
import { esc } from "~/modules/messenger/render";
import type { ActionDefinition, Screen } from "~/modules/messenger/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import {
  DEMO_OWNER,
  DEMO_STAFF,
  OWNER_IDS,
  RecordingTransport,
  SHOP_OWNER,
  SHOP_STAFF,
  STAFF_SUB,
  UUID_RE,
  addStaff,
  buttonData,
  clock,
  confirmationRow,
  envelope,
  ev,
  joined,
  lastJournal,
  linkChat,
  makeDeps,
  setPolicy,
  useAction,
  useScreen,
} from "./helpers";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
/**
 * B7 (варіант «а» ведучого): payload БЕЗ персональних даних (тестові дії — лише числа) лишається й після завершення —
 * повтор того самого підтвердження його читає (S8-2B); очищення одразу — лише для order.update_field
 * (tests/stage8/core/payload-retention.test.ts).
 */
const kept = (payload: Record<string, unknown>) => ({ payload, payloadSha256: sha(JSON.stringify(payload)) });
const executed: string[] = [];
const nPayload = z.object({ n: z.number().int() }).strict();

const action = (name: string, extra: Partial<ActionDefinition<{ n: number }>> = {}): ActionDefinition<{ n: number }> => ({
  name,
  permissions: ["orders.edit"],
  async: false,
  parse: (p) => nPayload.parse(p),
  execute: async (req) => {
    executed.push(`${name}:${req.payload.n}:${req.actor.id}`);
    return { html: esc(`${name} done ${req.payload.n}`), outcome: "ok", code: "written", buttons: [[{ text: "Menu", callback: "m:m" }]] };
  },
  ...extra,
});

const ACTIONS: Array<ActionDefinition<{ n: number }>> = [
  action("test.write"),
  action("test.async", { async: true }),
  action("test.owner", { permissions: [], ownerOnly: true }),
  action("test.fail", {
    execute: async () => {
      throw new DomainError("error.conflict", 409);
    },
  }),
  action("test.boom", {
    execute: async () => {
      throw new Error("unexpected failure SECRET-TEXT-7");
    },
  }),
];
const sizePayload = z.object({ size: z.number().int().min(0).max(5_000_000) }).strict();
/** Важке читання без підтвердження: документ після результату. */
const DOC_ACTION: ActionDefinition<{ size: number }> = {
  name: "test.doc",
  permissions: ["orders.view"],
  async: true,
  confirm: false,
  parse: (p) => sizePayload.parse(p),
  execute: async (req) => {
    executed.push(`test.doc:${req.payload.size}:${req.actor.id}`);
    return {
      html: esc("documents ready"),
      outcome: "ok",
      code: "sent",
      extra: [{ kind: "document", file: { name: "fictional.pdf", contentType: "application/pdf", bytes: new Uint8Array(req.payload.size) }, caption: "fictional", protect: true }],
    };
  },
};

/** Вигаданий розділ із кнопками «перевірка → підтвердження» і «відкладене читання». */
const TEST_SCREEN: Screen = {
  ns: "zt",
  requiredAny: [],
  verbs: {
    ask: async (req, args) => confirmationReply(req, { action: `test.${args[0]}`, payload: { n: Number(args[1] ?? 1) }, html: esc("Do it?") }),
    doc: async (req, args) => startDeferredAction(req, { action: "test.doc", payload: { size: Number(args[0] ?? 10) }, progressHtml: esc("Preparing documents…") }),
    dfw: async (req) => startDeferredAction(req, { action: "test.write", payload: { n: 1 }, progressHtml: esc("…") }),
  },
};

describe("messenger confirmations and deferred actions", () => {
  let env: TestEnv;
  let transport: RecordingTransport;
  let d: CoreDeps;
  let prod: CoreDeps;
  const time = clock();
  const A = "700003001"; // власник (демо)
  const B = "700003002"; // працівник (демо)
  const P = "700003003"; // власник (робочий режим)
  const PS = "700003004"; // працівник (робочий режим)
  beforeEach(() => time.advance(61_000));

  beforeAll(async () => {
    env = await createTestEnv();
    transport = new RecordingTransport();
    d = makeDeps(env, { transport, now: time.now });
    prod = makeDeps(env, { mode: "production", transport, now: time.now, ownerIds: OWNER_IDS });
    useScreen(TEST_SCREEN);
    for (const a of ACTIONS) useAction(a);
    useAction(DOC_ACTION);
    await addStaff(env, STAFF_SUB);
    await linkChat(d, DEMO_OWNER, A);
    await linkChat(d, DEMO_STAFF, B);
    // Та сама база: прив'язки робочого режиму — інші користувачі (shopify:…).
    await linkChat(prod, SHOP_OWNER, P);
    await linkChat(prod, SHOP_STAFF, PS);
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  async function preview(deps: CoreDeps, chat: string, which = "write", n = 1): Promise<{ id: string; messageId: number }> {
    transport.reset();
    const r = await processInbound(deps, envelope(chat, ev.callback(`zt:ask:${which}:${n}`, 1)));
    expect(r.outcome).toBe("confirmation_required");
    const yes = buttonData(r.actions, (t) => t.includes("Підтвердити"));
    const no = buttonData(r.actions, (t) => t.includes("Скасувати"));
    const id = yes!.split(":")[2]!;
    expect(id).toMatch(UUID_RE);
    expect(no).toBe(`cf:n:${id}`);
    const row = await confirmationRow(env, id);
    expect(row.messageId).not.toBeNull();
    return { id, messageId: row.messageId! };
  }
  const press = (deps: CoreDeps, chat: string, verb: "y" | "n", id: string, messageId: number | null) =>
    processInbound(deps, envelope(chat, ev.callback(`cf:${verb}:${id}`, messageId)));
  const handlers = (transportGetter: () => RecordingTransport | null = () => transport) =>
    createMessengerJobHandlers({ db: env.handle.db, baseCtx: () => prod.ctx, transport: transportGetter, ownerIds: () => OWNER_IDS });
  const job = (confirmationId: string) => ({ payload: { confirmationId } }) as unknown as JobRow;

  it("preview → pending row bound to chat, actor, action and SHA-256 (10 min); «Confirm» executes ONCE and edits the message", async () => {
    executed.length = 0;
    const { id, messageId } = await preview(d, A, "write", 7);
    const row = await confirmationRow(env, id);
    expect(row).toMatchObject({ status: "pending", action: "test.write", actorId: "demo-owner", version: 1, payload: { n: 7 }, payloadSha256: sha('{"n":7}') });
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(MESSENGER_LIMITS.confirmationTtlMs);
    expect(joined(transport.sent(A))).toContain("Підтвердіть протягом 10 хв");

    const r = await press(d, A, "y", id, messageId);
    expect(r.outcome).toBe("ok");
    expect(r.actions[0]).toMatchObject({ kind: "answer" });
    expect(r.actions[1]).toMatchObject({ kind: "edit", messageId, html: "test.write done 7", buttons: [[{ text: "Menu", callback: "m:m" }]] });
    expect(executed).toEqual(["test.write:7:demo-owner"]);
    expect(await confirmationRow(env, id)).toMatchObject({ status: "done", resultCode: "written", version: 3, ...kept({ n: 7 }) });
    expect(CLEARED_PAYLOAD_SHA256).toBe(sha("{}"));
    expect(await lastJournal(env)).toMatchObject({ kind: "callback", action: "test.write", outcome: "ok", targetType: "confirmation", targetId: id });

    // Повторне натискання (подвійний клік / старе повідомлення) — нічого.
    const again = await press(d, A, "y", id, messageId);
    expect(again.outcome).toBe("ignored");
    expect(joined(again.actions)).toContain("вже оброблено");
    expect(executed).toHaveLength(1);
  });

  it("«Cancel» → cancelled, nothing executed; a later «Confirm» does nothing", async () => {
    executed.length = 0;
    const { id, messageId } = await preview(d, A);
    const r = await press(d, A, "n", id, messageId);
    expect(r.outcome).toBe("cancelled");
    expect(r.actions[1]).toMatchObject({ kind: "edit", messageId, html: "Скасовано — нічого не змінено." });
    expect(await confirmationRow(env, id)).toMatchObject({ status: "cancelled", resultCode: "cancelled", ...kept({ n: 1 }) });
    expect((await press(d, A, "y", id, messageId)).outcome).toBe("ignored");
    expect(executed).toHaveLength(0);
  });

  it("expired: «Confirm» after 10 minutes → expired (CAS), nothing executed", async () => {
    executed.length = 0;
    const { id, messageId } = await preview(d, A);
    time.advance(MESSENGER_LIMITS.confirmationTtlMs + 1_000);
    const r = await press(d, A, "y", id, messageId);
    expect(r.outcome).toBe("expired");
    expect(joined(r.actions)).toContain("Строк підтвердження минув");
    expect(await confirmationRow(env, id)).toMatchObject({ status: "expired", resultCode: "expired" });
    expect(executed).toHaveLength(0);
  });

  it("another chat or another actor cannot use the confirmation", async () => {
    executed.length = 0;
    const { id } = await preview(d, A);
    const other = await press(d, B, "y", id, null);
    expect(other.outcome).toBe("forbidden");
    expect(joined(other.actions)).toContain("Кнопка застаріла");
    expect((await press(d, B, "n", id, null)).outcome).toBe("forbidden");
    // Той самий чат, але рядок належить іншому актору (напр., чат перейшов до іншого користувача) — так само.
    await env.handle.db.update(messengerConfirmations).set({ actorId: "demo-staff" }).where(eq(messengerConfirmations.id, id));
    expect((await press(d, A, "y", id, null)).outcome).toBe("forbidden");
    expect(await confirmationRow(env, id)).toMatchObject({ status: "pending" });
    expect(executed).toHaveLength(0);
  });

  it("a permission removed between the preview and the click → cancelled «forbidden», nothing executed", async () => {
    executed.length = 0;
    const { id, messageId } = await preview(prod, PS);
    await addStaff(env, STAFF_SUB, { revoke: ["orders.edit"] });
    try {
      const r = await press(prod, PS, "y", id, messageId);
      expect(r.outcome).toBe("forbidden");
      expect(joined(r.actions)).toContain("Немає прав");
      expect(await confirmationRow(env, id)).toMatchObject({ status: "cancelled", resultCode: "forbidden" });
      expect(executed).toHaveLength(0);
    } finally {
      await addStaff(env, STAFF_SUB);
    }
  });

  it("ownerOnly actions: staff cannot even get a confirmation («owner only»)", async () => {
    const r = await processInbound(d, envelope(B, ev.callback("zt:ask:owner:1", 1)));
    expect(r.outcome).toBe("forbidden");
    expect(joined(r.actions)).toContain("лише власнику");
    const before = (await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.action, "test.owner"))).length;
    expect(before).toBe(0);
    const owner = await preview(d, A, "owner");
    expect((await press(d, A, "y", owner.id, owner.messageId)).outcome).toBe("ok");
  });

  it("async action in demo: «⏳» and the result right after the reply (same request), plus a job journal row", async () => {
    executed.length = 0;
    const { id, messageId } = await preview(d, A, "async", 3);
    const r = await press(d, A, "y", id, messageId);
    expect(r.outcome).toBe("confirmed");
    expect(r.actions.map((a) => a.kind)).toEqual(["answer", "edit", "edit"]);
    expect(r.actions[1]).toMatchObject({ messageId, html: "⏳ Виконую…" });
    expect(r.actions[2]).toMatchObject({ messageId, html: "test.async done 3" });
    expect(executed).toEqual(["test.async:3:demo-owner"]);
    expect(await confirmationRow(env, id)).toMatchObject({ status: "done", resultCode: "written" });
    expect(await env.handle.db.select().from(jobs).where(eq(jobs.type, MESSENGER_JOB.action))).toHaveLength(0);
    const [jobRow] = await env.handle.db.select().from(messengerJournal).where(and(eq(messengerJournal.kind, "job"), eq(messengerJournal.targetId, id)));
    expect(jobRow).toMatchObject({ action: "test.async", outcome: "ok", actorId: "demo-owner", actorRole: "owner" });
  });

  it("async action in production: a messenger.action job (dedupe msgr-act:<id>) instead of execution; the job edits the same message", async () => {
    executed.length = 0;
    const { id, messageId } = await preview(prod, P, "async", 4);
    const r = await press(prod, P, "y", id, messageId);
    expect(r.outcome).toBe("confirmed");
    expect(r.actions.map((a) => a.kind)).toEqual(["answer", "edit"]);
    expect(executed).toHaveLength(0);
    const queued = await env.handle.db.select().from(jobs).where(eq(jobs.dedupeKey, `msgr-act:${id}`));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ type: "messenger.action", status: "queued", payload: { confirmationId: id } });
    // D2: завдання — не раніше ніж через DEFERRED_JOB_DELAY_MS: спершу «⏳ Виконую…», потім результат (не навпаки).
    expect(queued[0]!.runAt.getTime() - time.now().getTime()).toBe(DEFERRED_JOB_DELAY_MS);
    expect(DEFERRED_JOB_DELAY_MS).toBeGreaterThanOrEqual(2_000);
    // Поки виконується — payload потрібен завданню.
    expect(await confirmationRow(env, id)).toMatchObject({ status: "executing", ...kept({ n: 4 }) });

    transport.reset();
    await handlers()[MESSENGER_JOB.action]!.run(job(id));
    expect(executed).toEqual([`test.async:4:${SHOP_OWNER.id}`]);
    expect(transport.sent(P)).toEqual([expect.objectContaining({ kind: "edit", messageId, html: "test.async done 4" })]);
    expect(await confirmationRow(env, id)).toMatchObject({ status: "done", ...kept({ n: 4 }) });
    // Повтор завдання — нічого (рядок уже done).
    await handlers()[MESSENGER_JOB.action]!.run(job(id));
    expect(executed).toHaveLength(1);
  });

  it("errors inside the action → failed with the code and a message; unexpected errors give a generic text", async () => {
    const fail = await preview(d, A, "fail");
    const r1 = await press(d, A, "y", fail.id, fail.messageId);
    expect(r1.outcome).toBe("refused");
    expect(joined(r1.actions)).toContain("Дані змінилися");
    expect(await confirmationRow(env, fail.id)).toMatchObject({ status: "failed", resultCode: "error.conflict" });
    const boom = await preview(d, A, "boom");
    const r2 = await press(d, A, "y", boom.id, boom.messageId);
    expect(r2.outcome).toBe("error");
    expect(joined(r2.actions)).toContain("Сталася помилка");
    expect(joined(r2.actions)).not.toContain("SECRET-TEXT");
    expect(await confirmationRow(env, boom.id)).toMatchObject({ status: "failed", resultCode: "error" });
  });

  it("a stored payload that no longer matches its SHA-256 is refused (failed «invalid_payload»), nothing executed", async () => {
    executed.length = 0;
    const { id, messageId } = await preview(d, A, "write", 5);
    await env.handle.db.update(messengerConfirmations).set({ payload: { n: 500 } }).where(eq(messengerConfirmations.id, id));
    const r = await press(d, A, "y", id, messageId);
    expect(r.outcome).toBe("invalid");
    expect(await confirmationRow(env, id)).toMatchObject({ status: "failed", resultCode: "invalid_payload" });
    expect(executed).toHaveLength(0);
  });

  it("confirm: false actions cannot be confirmed through cf:y; confirmed actions cannot be started as deferred", async () => {
    executed.length = 0;
    // Підтвердження для дії з confirm: false не створюється…
    const asked = await processInbound(d, envelope(A, ev.callback("zt:ask:doc:1", 1)));
    expect(asked.outcome).toBe("refused");
    expect(joined(asked.actions)).toContain("Ця дія недоступна");
    // …а підкладений рядок pending для неї cf:y не виконає.
    const link = (await env.handle.db.select().from(messengerConfirmations).limit(1))[0]!.linkId;
    const [forged] = await env.handle.db
      .insert(messengerConfirmations)
      .values({ linkId: link, actorId: "demo-owner", action: "test.doc", payload: { size: 1 }, payloadSha256: sha('{"size":1}'), createdAt: time.now(), expiresAt: new Date(time.now().getTime() + 600_000) })
      .returning();
    const r = await press(d, A, "y", forged!.id, null);
    expect(r.outcome).toBe("invalid");
    expect(await confirmationRow(env, forged!.id)).toMatchObject({ status: "failed", resultCode: "not_confirmable" });
    // Дія з підтвердженням не запускається як відкладена.
    const deferred = await processInbound(d, envelope(A, ev.callback("zt:dfw", 1)));
    expect(deferred.outcome).toBe("refused");
    expect(joined(deferred.actions)).toContain("Ця дія недоступна");
    expect(executed).toHaveLength(0);
  });

  it("deferred heavy read in production: row «executing» + job (runAt +2 s); the job edits the progress message, then sends the document", async () => {
    executed.length = 0;
    transport.reset();
    const r = await processInbound(prod, envelope(P, ev.callback("zt:doc:2048", 1)));
    expect(r.outcome).toBe("ok");
    const progress = r.actions.find((a) => a.kind === "message");
    expect(progress).toMatchObject({ html: "Preparing documents…", confirmationId: expect.stringMatching(UUID_RE) });
    const id = (progress as { confirmationId: string }).confirmationId;
    const row = await confirmationRow(env, id);
    expect(row).toMatchObject({ status: "executing", action: "test.doc", payloadSha256: sha('{"size":2048}') });
    expect(row.messageId).not.toBeNull();
    const [queued] = await env.handle.db.select().from(jobs).where(eq(jobs.dedupeKey, `msgr-act:${id}`));
    expect(queued!.runAt.getTime() - time.now().getTime()).toBe(2_000);
    expect(executed).toHaveLength(0);

    transport.reset();
    await handlers()[MESSENGER_JOB.action]!.run(job(id));
    const sent = transport.sent(P);
    expect(sent.map((a) => a.kind)).toEqual(["edit", "document"]);
    expect(sent[0]).toMatchObject({ messageId: row.messageId, html: "documents ready" });
    expect(sent[1]).toMatchObject({ kind: "document", protect: true, file: expect.objectContaining({ name: "fictional.pdf" }) });
    expect(await confirmationRow(env, id)).toMatchObject({ status: "done", resultCode: "sent", ...kept({ size: 2048 }) });
    expect(executed).toEqual([`test.doc:2048:${SHOP_OWNER.id}`]);
  });

  it("deferred heavy read: tapping again while the same request still runs → «already running», no second row or job (A4)", async () => {
    executed.length = 0;
    const docRows = async (size: number) =>
      (await env.handle.db.select().from(messengerConfirmations).where(and(eq(messengerConfirmations.action, "test.doc"), eq(messengerConfirmations.payloadSha256, sha(`{"size":${size}}`)))));
    const first = await processInbound(prod, envelope(P, ev.callback("zt:doc:777", 1)));
    expect(first.outcome).toBe("ok");
    const id = (first.actions.find((a) => a.kind === "message") as { confirmationId: string }).confirmationId;

    // Ще раз (і ще) — поки рядок «executing»: лише сповіщення-відповідь, жодного нового рядка чи завдання.
    for (let i = 0; i < 2; i++) {
      const cb = ev.callback("zt:doc:777", 1) as Extract<ReturnType<typeof ev.callback>, { kind: "callback" }>;
      const again = await processInbound(prod, envelope(P, cb));
      expect(again.outcome).toBe("ignored");
      expect(again.actions).toEqual([{ kind: "answer", callbackId: cb.callbackId, text: "Дія вже виконується." }]);
      expect(await lastJournal(env)).toMatchObject({ action: "test.doc", outcome: "ignored", targetType: "confirmation", targetId: id });
    }
    expect((await docRows(777)).map((r) => [r.id, r.status])).toEqual([[id, "executing"]]);
    expect(await env.handle.db.select().from(jobs).where(eq(jobs.dedupeKey, `msgr-act:${id}`))).toHaveLength(1);
    expect((await env.handle.db.select().from(jobs).where(eq(jobs.type, MESSENGER_JOB.action))).filter((j) => (j.payload as { confirmationId?: string }).confirmationId === id)).toHaveLength(1);

    // Інший payload (інший документ) — окремий запуск.
    expect((await processInbound(prod, envelope(P, ev.callback("zt:doc:778", 1)))).outcome).toBe("ok");
    expect(await docRows(778)).toHaveLength(1);

    // Після завершення — нове натискання знову запускає (новий рядок).
    await handlers()[MESSENGER_JOB.action]!.run(job(id));
    expect(executed).toEqual([`test.doc:777:${SHOP_OWNER.id}`]);
    const next = await processInbound(prod, envelope(P, ev.callback("zt:doc:777", 1)));
    expect(next.outcome).toBe("ok");
    const rows = await docRows(777);
    expect(rows.filter((r) => r.status === "executing").map((r) => r.id)).not.toContain(id);
    expect(rows.filter((r) => r.status === "executing")).toHaveLength(1);

    // «Завислий» рядок (процес упав) після строку не блокує нового запиту.
    time.advance(MESSENGER_LIMITS.confirmationTtlMs + 1_000);
    expect((await processInbound(prod, envelope(P, ev.callback("zt:doc:777", 1)))).outcome).toBe("ok");
    expect((await docRows(777)).filter((r) => r.status === "executing")).toHaveLength(2);
  });

  it("the job re-checks everything: deactivated staff → failed «actor_forbidden» + message; unlinked chat → failed without a message", async () => {
    executed.length = 0;
    const staffAsync = await preview(prod, PS, "async");
    await press(prod, PS, "y", staffAsync.id, staffAsync.messageId);
    await addStaff(env, STAFF_SUB, { active: false });
    try {
      transport.reset();
      await handlers()[MESSENGER_JOB.action]!.run(job(staffAsync.id));
      expect(await confirmationRow(env, staffAsync.id)).toMatchObject({ status: "failed", resultCode: "actor_forbidden" });
      expect(joined(transport.sent(PS))).toContain("Доступ до бота вимкнено");
    } finally {
      await addStaff(env, STAFF_SUB);
    }
    const ownerAsync = await preview(prod, P, "async");
    await press(prod, P, "y", ownerAsync.id, ownerAsync.messageId);
    await processInbound(prod, envelope(P, ev.command("logout")));
    const logoutId = (await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.action, "link.logout")))
      .filter((c) => c.status === "pending")
      .at(-1)!.id;
    expect((await press(prod, P, "y", logoutId, null)).outcome).toBe("ok");
    transport.reset();
    await handlers()[MESSENGER_JOB.action]!.run(job(ownerAsync.id));
    expect(await confirmationRow(env, ownerAsync.id)).toMatchObject({ status: "failed", resultCode: "link_inactive" });
    expect(transport.sent()).toHaveLength(0);
    expect(executed).toHaveLength(0);
    await linkChat(prod, SHOP_OWNER, P);
  });

  it("no transport (no TELEGRAM_BOT_TOKEN) → failed «transport_unavailable» without executing; a dead job → failed «job_dead» + message", async () => {
    executed.length = 0;
    const a = await preview(prod, P, "async");
    await press(prod, P, "y", a.id, a.messageId);
    await handlers(() => null)[MESSENGER_JOB.action]!.run(job(a.id));
    expect(await confirmationRow(env, a.id)).toMatchObject({ status: "failed", resultCode: "transport_unavailable" });

    const b = await preview(prod, P, "async");
    await press(prod, P, "y", b.id, b.messageId);
    transport.reset();
    await handlers()[MESSENGER_JOB.action]!.onDead!(job(b.id), "boom");
    expect(await confirmationRow(env, b.id)).toMatchObject({ status: "failed", resultCode: "job_dead" });
    expect(transport.sent(P)).toEqual([expect.objectContaining({ kind: "edit", messageId: b.messageId, html: "Не вдалося виконати дію. Спробуйте ще раз." })]);
    expect(executed).toHaveLength(0);
    // Неправильний payload завдання — тихо нічого.
    await handlers()[MESSENGER_JOB.action]!.run({ payload: { confirmationId: "x" } } as unknown as JobRow);
  });

  it("a background action when the owner has turned the bot off → failed «bot_disabled», the chat is told, nothing executed", async () => {
    executed.length = 0;
    const a = await preview(prod, P, "async");
    await press(prod, P, "y", a.id, a.messageId);
    await setPolicy(env, { enabled: false });
    try {
      transport.reset();
      await handlers()[MESSENGER_JOB.action]!.run(job(a.id));
      expect(await confirmationRow(env, a.id)).toMatchObject({ status: "failed", resultCode: "bot_disabled" });
      expect(transport.sent(P)).toEqual([expect.objectContaining({ kind: "edit", messageId: a.messageId, html: "Бот вимкнено власником." })]);
      expect(executed).toHaveLength(0);
    } finally {
      await setPolicy(env, { enabled: true });
    }
  });

  it("/cancel also cancels this chat's pending confirmations like «✖️ Cancel» (CAS, buttons removed) — E20", async () => {
    executed.length = 0;
    const a = await preview(d, A, "write", 11);
    const b = await preview(d, A, "write", 12);
    const other = await preview(d, B, "write", 13);
    transport.reset();
    const r = await processInbound(d, envelope(A, ev.command("cancel")));
    expect(r.outcome).toBe("cancelled");
    const edits = r.actions.filter((x) => x.kind === "edit");
    expect(edits.map((x) => (x as { messageId: number }).messageId).sort((p, q) => p - q)).toEqual([a.messageId, b.messageId].sort((p, q) => p - q));
    for (const e of edits) {
      expect(e).toMatchObject({ kind: "edit", html: "Скасовано — нічого не змінено." });
      expect(e).not.toHaveProperty("buttons");
    }
    expect(r.actions.at(-1)).toMatchObject({ kind: "message", html: "Скасовано — нічого не змінено." });
    for (const [c, n] of [[a, 11], [b, 12]] as const) expect(await confirmationRow(env, c.id)).toMatchObject({ status: "cancelled", resultCode: "cancelled", ...kept({ n }) });
    expect(await lastJournal(env)).toMatchObject({ action: "cmd.cancel", outcome: "cancelled", kind: "command" });
    // Інший чат / інший користувач — не зачеплено.
    expect(await confirmationRow(env, other.id)).toMatchObject({ status: "pending", payload: { n: 13 } });
    // «Підтвердити» на скасованому — нічого.
    expect((await press(d, A, "y", a.id, a.messageId)).outcome).toBe("ignored");
    expect(executed).toHaveLength(0);
    // Нічого не лишилося — «Немає незавершеної дії»; прострочене підтвердження /cancel не «скасовує».
    expect(joined((await processInbound(d, envelope(A, ev.command("cancel")))).actions)).toBe("Немає незавершеної дії.");
    const late = await preview(d, A, "write", 14);
    time.advance(MESSENGER_LIMITS.confirmationTtlMs + 1_000);
    const r2 = await processInbound(d, envelope(A, ev.command("cancel")));
    expect(joined(r2.actions)).toBe("Немає незавершеної дії.");
    expect(await confirmationRow(env, late.id)).toMatchObject({ status: "pending" });
    await press(d, B, "n", other.id, other.messageId);
  });

  it("/logout → confirmation «link.logout» → the chat is unlinked (audit via bot) and the keyboard removed", async () => {
    const chat = "700003099";
    await linkChat(d, DEMO_STAFF, chat);
    transport.reset();
    const asked = await processInbound(d, envelope(chat, ev.command("logout")));
    const yes = buttonData(asked.actions, (t) => t.includes("Підтвердити"))!;
    const id = yes.split(":")[2]!;
    const done = await press(d, chat, "y", id, (await confirmationRow(env, id)).messageId);
    expect(done.outcome).toBe("ok");
    expect(done.actions.at(-1)).toMatchObject({ kind: "message", replyKeyboard: "remove" });
    expect(joined(done.actions)).toContain("Чат відв'язано");
    expect(await confirmationRow(env, id)).toMatchObject({ status: "done", resultCode: "unlinked" });
    expect((await processInbound(d, envelope(chat, ev.command("menu")))).outcome).toBe("not_linked");
  });
});
