/**
 * Повторна доставка оновлення Telegram, обробку якого перервало падіння процесу (стабілізація перед запуском): натискання
 * працівника не губиться і не виконується двічі.
 *
 * Модель падіння: обробник виконав і зафіксував свою роботу, а позначка «оброблено» (finishJournal) не записалась —
 * процес загинув (Proxy над db: оновлення messenger_journal «зависає» назавжди, обробка далі не йде — ні запису, ні
 * відповіді). Рядок журналу лишається «почато» (finished_at NULL), Telegram не отримав 200 і повторює те саме update_id:
 * - раніше ніж за 60 с — «зачекайте» (retryLater → вебхук 503, без жодної дії);
 * - пізніше — рядок перехоплюється (CAS) і оновлення обробляється ще раз, РІВНО один раз (обробник бачить req.redelivered);
 * - після завершеної обробки — звичайний дублікат (200, без дій).
 * Обробники на цьому шляху ідемпотентні: «Взяти», «Зібрано», «Немає товару» / «Інша проблема» (без і з коментарем),
 * «Запаковано» через підтвердження (CAS; виконання, перерване посередині, — продовжується тією самою ідемпотентною дією),
 * /start з кодом прив'язки. PGlite (і PostgreSQL з TEST_DATABASE_URL), демо-база, вигадані дані; Telegram не викликається.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { auditLog, issueEvents, issues, messengerConfirmations, messengerJournal, messengerLinkCodes, messengerLinks, orderPacking } from "~/db/schema";
import { logger } from "~/lib/logger.server";
import { processInbound, type CoreDeps } from "~/modules/messenger/core.server";
import { INBOUND_RECLAIM_AFTER_MS, beginJournal } from "~/modules/messenger/journal.server";
import { createLinkCode } from "~/modules/messenger/links.server";
import { esc } from "~/modules/messenger/render";
import type { BotRequest, InboundEnvelope, OutAction } from "~/modules/messenger/types";
import { loadPickingCard } from "~/modules/packing/picking.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, OWNER_IDS, RecordingTransport, SENDER, clock, envelope, ev, linkChat, setPolicy, useScreen } from "./helpers";

type Db = TestEnv["handle"]["db"];

const STAFF = "sim-rp-staff";
const DAY_MS = 24 * 60 * 60 * 1000;
let updateSeq = 7_700_000;

/**
 * db, у якій процес «гине» рівно перед записом «оброблено»: оновлення messenger_journal не виконується і не завершується
 * ніколи (процес зупинено); died — момент «смерті» (уся робота обробника до цього вже зафіксована). Решта — як завжди.
 */
function dyingBeforeFinish(db: Db): { db: Db; died: Promise<void> } {
  let reached: () => void = () => {};
  const died = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const never = new Promise<never>(() => {});
  const stuck: Record<string, unknown> = {};
  for (const k of ["set", "where", "returning"]) stuck[k] = () => stuck;
  stuck.then = (ok: (v: never) => unknown, fail: (e: unknown) => unknown) => never.then(ok, fail);
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === "update") {
        return (table: unknown) => {
          if (table !== messengerJournal) return target.update(table as never);
          reached();
          return stuck;
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { db: proxy, died };
}

describe("redelivered updates after a crash mid-handling", () => {
  let env: TestEnv;
  const time = clock(new Date(Date.now() + 30 * DAY_MS));
  let transport: RecordingTransport;
  let deps: CoreDeps;

  beforeAll(async () => {
    env = await createTestEnv();
    await setPolicy(env, { personalData: "on_request", allowStaff: true });
    transport = new RecordingTransport();
    deps = { ctx: { ...env.ctx(DEMO_OWNER), mode: "demo", now: time.now }, transport, ownerIds: OWNER_IDS };
    await linkChat(deps, DEMO_STAFF, STAFF);
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const update = (event: InboundEnvelope["event"], address = STAFF) => envelope(address, event, { updateId: ++updateSeq, at: time.now() });
  const journalOf = async (updateId: number | null) => (await env.handle.db.select().from(messengerJournal).where(eq(messengerJournal.updateId, updateId!)))[0]!;
  /** Перша спроба: обробник відпрацював, процес загинув до позначки «оброблено» (обробка так і не завершилась). */
  async function crashOnce(e: InboundEnvelope) {
    time.advance(2_000);
    const dying = dyingBeforeFinish(env.handle.db);
    void processInbound({ ...deps, ctx: { ...deps.ctx, db: dying.db } }, e);
    await dying.died;
    const row = await journalOf(e.updateId);
    expect(row.finishedAt).toBeNull();
    return row;
  }
  /** Telegram повторює те саме оновлення через ms. */
  async function redeliver(e: InboundEnvelope, ms: number) {
    time.advance(ms);
    return processInbound(deps, e);
  }
  const toasts = (actions: readonly OutAction[]) => actions.filter((a) => a.kind === "answer").map((a) => (a.kind === "answer" ? (a.text ?? "") : ""));

  it("a redelivery < 60 s after the crash is «retry later» (no action, webhook 503); later the update is handled again exactly ONCE; after that it is a plain duplicate", async () => {
    const seen: Array<{ since: string | null }> = [];
    useScreen({
      ns: "zr",
      requiredAny: [],
      verbs: {
        go: async (req: BotRequest) => {
          seen.push({ since: req.redelivered?.since.toISOString() ?? null });
          return { actions: [{ kind: "message", html: esc(`handled ${seen.length}`) }], journal: { action: "test.go", outcome: "ok" } };
        },
      },
    });
    const e = update(ev.callback("zr:go"));
    const crashed = await crashOnce(e);
    expect(seen).toHaveLength(1);

    const early = await redeliver(e, INBOUND_RECLAIM_AFTER_MS - 10_000);
    expect(early).toMatchObject({ outcome: "duplicate", actions: [], retryLater: true });
    expect(seen).toHaveLength(1);

    const warn = vi.spyOn(logger, "warn");
    const again = await redeliver(e, 11_000);
    expect(again.outcome).toBe("ok");
    expect(again.retryLater).toBeUndefined();
    expect(seen).toEqual([{ since: null }, { since: crashed.at.toISOString() }]);
    expect(warn).toHaveBeenCalledWith("messenger.inbound_reprocessed", { event: "callback" });
    const row = await journalOf(e.updateId);
    expect(row).toMatchObject({ action: "test.go", outcome: "ok", id: crashed.id });
    expect(row.finishedAt).not.toBeNull();

    const late = await redeliver(e, 10 * 60_000);
    expect(late).toMatchObject({ outcome: "duplicate", actions: [] });
    expect(late.retryLater).toBeUndefined();
    expect(seen).toHaveLength(2);
    expect(await env.handle.db.select().from(messengerJournal).where(eq(messengerJournal.updateId, e.updateId!))).toHaveLength(1);
  });

  it("handled errors finish the journal row too (never reprocessed); rows of the previous version: finished ones are duplicates, abandoned ones (none / error, no finished_at) are reclaimed after 60 s", async () => {
    useScreen({
      ns: "zx",
      requiredAny: [],
      verbs: {
        boom: async () => {
          throw new Error("handler failed (test)");
        },
      },
    });
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const e = update(ev.callback("zx:boom"));
    time.advance(2_000);
    const r = await processInbound(deps, e);
    expect(r.outcome).toBe("error");
    expect((await journalOf(e.updateId)).finishedAt).not.toBeNull();
    expect(await redeliver(e, 5 * 60_000)).toMatchObject({ outcome: "duplicate", actions: [] });

    // Попередня версія (818500a) не писала finished_at: завершений рядок (дія записана) — дублікат.
    const at = time.now();
    const begin = { channel: "telegram" as const, addressSha256: "0".repeat(64), kind: "callback" as const };
    await env.handle.db.insert(messengerJournal).values({ ...begin, updateId: 991_001, action: "picking.take", outcome: "ok", at: new Date(at.getTime() - 10 * 60_000), finishedAt: null });
    expect(await beginJournal(env.handle.db, { ...begin, updateId: 991_001, at })).toEqual({ kind: "duplicate" });
    // …покинутий посеред обробки (none / error): молодший за 60 с — «зачекайте», старший — перехоплюється.
    await env.handle.db.insert(messengerJournal).values({ ...begin, updateId: 991_002, action: "none", outcome: "error", at: new Date(at.getTime() - 30_000), finishedAt: null });
    expect(await beginJournal(env.handle.db, { ...begin, updateId: 991_002, at })).toEqual({ kind: "in_progress" });
    const stale = new Date(at.getTime() - 5 * 60_000);
    await env.handle.db.insert(messengerJournal).values({ ...begin, updateId: 991_003, action: "none", outcome: "error", at: stale, finishedAt: null });
    expect(await beginJournal(env.handle.db, { ...begin, updateId: 991_003, at })).toMatchObject({ kind: "process", redelivered: { since: stale } });
    // Оновлення без update_id (симулятор) завжди обробляються.
    expect(await beginJournal(env.handle.db, { ...begin, updateId: null, at })).toMatchObject({ kind: "process", redelivered: null });
  });

  // PostgreSQL з двома пулами з'єднань — tests/ops/duplicates/telegram-pg.test.ts (той самий випадок через ядро).
  it.skipIf(Boolean(process.env.TEST_DATABASE_URL))("two instances get the same stale update at once → exactly one reclaims it (CAS), the other is told to retry later", async () => {
    const at = time.now();
    const begin = { channel: "telegram" as const, addressSha256: "1".repeat(64), kind: "callback" as const };
    await env.handle.db.insert(messengerJournal).values({ ...begin, updateId: 991_100, action: "none", outcome: "error", at: new Date(at.getTime() - 5 * 60_000), finishedAt: null });
    const results = await Promise.all([beginJournal(env.handle.db, { ...begin, updateId: 991_100, at }), beginJournal(env.handle.db, { ...begin, updateId: 991_100, at })]);
    expect(results.map((r) => r.kind).sort()).toEqual(["in_progress", "process"]);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Кнопки комплектації на шляху повторної обробки
  // ---------------------------------------------------------------------------------------------------------------

  async function auditCount(orderId: string, action: string) {
    return (await env.handle.db.select().from(auditLog).where(and(eq(auditLog.entityId, orderId), eq(auditLog.action, action)))).length;
  }
  async function packing(orderId: string) {
    const [row] = await env.handle.db.select().from(orderPacking).where(eq(orderPacking.orderId, orderId));
    return row ?? null;
  }

  it("«✋ Take» and «✔️ Picked»: the redelivered press finds the work already done — same holder and times, no second audit entry", async () => {
    const id = await env.orderId("#1002");
    const take = update(ev.callback(`pk:take:${id}`));
    await crashOnce(take);
    const taken = await packing(id);
    expect(taken).toMatchObject({ startedBy: DEMO_STAFF.id });
    const r = await redeliver(take, INBOUND_RECLAIM_AFTER_MS + 1_000);
    expect(r.outcome).not.toBe("duplicate");
    expect(await packing(id)).toMatchObject({ startedBy: DEMO_STAFF.id, startedAt: taken!.startedAt, version: taken!.version });
    expect(await auditCount(id, "packing.started")).toBe(1);

    const pick = update(ev.callback(`pk:pick:${id}`));
    await crashOnce(pick);
    const picked = await packing(id);
    expect(picked!.pickedBy).toBe(DEMO_STAFF.id);
    const r2 = await redeliver(pick, INBOUND_RECLAIM_AFTER_MS + 1_000);
    expect(toasts(r2.actions).join(" ")).toMatch(/Уже зібрано/);
    expect(await packing(id)).toMatchObject({ pickedBy: DEMO_STAFF.id, pickedAt: picked!.pickedAt, version: picked!.version });
    expect(await auditCount(id, "packing.picked")).toBe(1);
  });

  it("«❗ Item missing» without a comment and «⚠️ Other problem» with a comment: the redelivered report adds no second issue event (a NEW press later still does)", async () => {
    const id = await env.orderId("#1003");
    await processInbound(deps, update(ev.callback(`pk:take:${id}`)));
    const line = (await loadPickingCard(env.handle.db, id)).items[0]!;

    const miss = update(ev.callback(`pk:miss:${id}:${line.lineId.slice(0, 8)}:n`));
    await crashOnce(miss);
    const [issue] = await env.handle.db.select().from(issues).where(eq(issues.fingerprint, `picking:missing:${id}:${line.lineId}`));
    expect(issue).toMatchObject({ code: "PICKING_ITEM_MISSING", status: "open" });
    const events = async () => env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, issue!.id));
    expect(await events()).toHaveLength(1);
    await redeliver(miss, INBOUND_RECLAIM_AFTER_MS + 1_000);
    expect(await events()).toHaveLength(1);
    // Нове натискання (інше оновлення) — це вже нове повідомлення працівника: запис у історії тієї самої проблеми.
    time.advance(5_000);
    await processInbound(deps, update(ev.callback(`pk:miss:${id}:${line.lineId.slice(0, 8)}:n`)));
    expect((await events()).map((x) => x.type)).toEqual(["opened", "comment"]);

    // «Інша проблема» → причина → коментар текстом: звіт і очищення кроку — одна транзакція.
    time.advance(5_000);
    await processInbound(deps, update(ev.callback(`pk:prob:${id}`)));
    time.advance(5_000);
    await processInbound(deps, update(ev.callback(`pk:prob:${id}:damaged`)));
    const comment = update(ev.text("Тріснула упаковка"));
    await crashOnce(comment);
    const [problem] = await env.handle.db.select().from(issues).where(eq(issues.fingerprint, `picking:problem:${id}:damaged`));
    const problemEvents = async () => env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, problem!.id));
    expect((await problemEvents()).map((x) => x.note)).toEqual(["Тріснула упаковка"]);
    const [link] = await env.handle.db.select().from(messengerLinks).where(and(eq(messengerLinks.address, STAFF), eq(messengerLinks.status, "active")));
    expect(link!.state).toBeNull();
    await redeliver(comment, INBOUND_RECLAIM_AFTER_MS + 1_000);
    expect((await problemEvents()).map((x) => x.note)).toEqual(["Тріснула упаковка"]);
  });

  it("«📦 Packed» via confirmation: a redelivered «Confirm» never runs it twice; an execution cut off mid-way (row left «executing») resumes with the same idempotent action", async () => {
    const id = await env.orderId("#1005");
    await processInbound(deps, update(ev.callback(`pk:take:${id}`)));
    time.advance(2_000);
    const ask = await processInbound(deps, update(ev.callback(`pk:pack:${id}`)));
    const yes = ask.actions.flatMap((a) => (a.kind === "message" || a.kind === "edit" ? (a.buttons ?? []).flat() : [])).find((b) => b.callback?.startsWith("cf:y:"))!.callback!;
    const press = update(ev.callback(yes));
    await crashOnce(press);
    const packed = await packing(id);
    expect(packed).toMatchObject({ status: "packed", packedBy: DEMO_STAFF.id });
    const [conf] = await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.id, yes.split(":")[2]!));
    expect(conf).toMatchObject({ status: "done" });

    const r = await redeliver(press, INBOUND_RECLAIM_AFTER_MS + 1_000);
    expect(toasts(r.actions).join(" ")).toBe("Цю дію вже оброблено.");
    expect(await packing(id)).toMatchObject({ status: "packed", packedAt: packed!.packedAt, version: packed!.version });
    expect(await auditCount(id, "packing.confirmed")).toBe(1);

    // Падіння ПОСЕРЕДИНІ виконання: дія зафіксована, підтвердження лишилось «executing» (finished_at NULL).
    await env.handle.db.update(messengerConfirmations).set({ status: "executing", finishedAt: null, resultCode: null }).where(eq(messengerConfirmations.id, conf!.id));
    await env.handle.db.update(messengerJournal).set({ action: "none", outcome: "error", finishedAt: null }).where(eq(messengerJournal.updateId, press.updateId!));
    const warn = vi.spyOn(logger, "warn");
    const resumed = await redeliver(press, INBOUND_RECLAIM_AFTER_MS + 1_000);
    expect(warn).toHaveBeenCalledWith("messenger.confirmation_resumed", { action: "picking.pack" });
    expect(resumed.outcome).not.toBe("duplicate");
    const [after] = await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.id, conf!.id));
    expect(after!.status).not.toBe("executing");
    expect(await packing(id)).toMatchObject({ status: "packed", packedAt: packed!.packedAt });
    expect(await auditCount(id, "packing.confirmed")).toBe(1);
    // Без повторної доставки той самий стан — «ще виконується» (нічого не запускається вдруге).
    await env.handle.db.update(messengerConfirmations).set({ status: "executing", finishedAt: null, resultCode: null }).where(eq(messengerConfirmations.id, conf!.id));
    time.advance(2_000);
    const fresh = await processInbound(deps, update(ev.callback(yes)));
    expect(toasts(fresh.actions).join(" ")).toMatch(/виконується|running/i);
  });

  it("/start with a link code: the redelivered update links the same chat again (no «invalid code», no failed attempt, one active link)", async () => {
    const address = "sim-rp-relink";
    const { code } = await createLinkCode({ ...deps.ctx, actor: DEMO_OWNER });
    const start = envelope(address, ev.start(code), { updateId: ++updateSeq, sender: SENDER, at: time.now() });
    await crashOnce(start);
    const links = async () => env.handle.db.select().from(messengerLinks).where(and(eq(messengerLinks.address, address), inArray(messengerLinks.status, ["active"])));
    expect(await links()).toHaveLength(1);
    transport.deliveries.length = 0;
    const r = await redeliver(start, INBOUND_RECLAIM_AFTER_MS + 1_000);
    expect(r.outcome).toBe("ok");
    expect(await links()).toHaveLength(1);
    const html = transport.sent(address).flatMap((a) => (a.kind === "message" ? [a.html] : [])).join("\n");
    expect(html).not.toMatch(/недійсн|invalid/i);
    const [row] = await env.handle.db.select().from(messengerLinkCodes).where(eq(messengerLinkCodes.linkId, (await links())[0]!.id));
    expect(row!.usedAt).not.toBeNull();
    const failures = await env.handle.db.select().from(messengerJournal).where(and(eq(messengerJournal.action, "link.redeem"), eq(messengerJournal.outcome, "invalid")));
    expect(failures).toHaveLength(0);
  });
});
