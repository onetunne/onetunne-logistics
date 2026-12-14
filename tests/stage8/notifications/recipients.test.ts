/**
 * Етап 8 (S8-3A): одержувачі сповіщень (docs/stage8-design.md §5.3, §10) — робочий режим із вигаданими користувачами
 * Shopify (власник — OWNER_SHOPIFY_USER_IDS, працівник — рядок staff_members), прив'язки — справжній потік ядра.
 * PGlite (і PostgreSQL з TEST_DATABASE_URL). Перевіряється: роль і дозволи (працівник ніколи не отримує повернення
 * коштів / щоденний звіт / критичні помилки / подію прив'язки; без warehouse.view — без складу й виробництва); вимкнений
 * тип; вимкнена / відв'язана прив'язка (рядки — skipped); вимкнений працівник; політика бота (enabled, allowStaff);
 * недоставні адреси (без токена) — нічого в черзі, курсори рухаються; нова прив'язка не отримує давніх подій.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { messengerJournal, messengerLinks, messengerOutbox } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import type { CoreDeps } from "~/modules/messenger/core.server";
import { disableLink, enableLink } from "~/modules/messenger/links.server";
import { runNotifyPass } from "~/modules/messenger/notifications/notify.server";
import { updateNotificationPrefs } from "~/modules/messenger/notifications/prefs.server";
import { readCursor } from "~/modules/messenger/notifications/sources.server";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";
import { OWNER_IDS, SHOP_OWNER, SHOP_STAFF, STAFF_SUB, addStaff, clock, linkChat, makeDeps, setPolicy } from "../core/helpers";
import {
  DAY_MS,
  MIN_MS,
  RecordingTransport,
  insertDeadJob,
  insertOrder,
  insertReceipt,
  insertRefund,
  insertStockAlert,
  nextDay,
  outbox,
  pass,
  plus,
  resetNotify,
  send,
  optInNewOrders,
} from "./helpers";

const OWNER_CHAT = "700300001";
const STAFF_CHAT = "700300002";

describe("notification recipients (production mode)", () => {
  let env: TestEnv;
  let deps: CoreDeps;
  const time = clock();
  let ownerLink = "";
  let staffLink = "";

  beforeAll(async () => {
    env = await createTestEnv();
    deps = makeDeps(env, { mode: "production", transport: new RecordingTransport(), now: time.now, ownerIds: OWNER_IDS });
    await addStaff(env, STAFF_SUB);
    ownerLink = await linkChat(deps, SHOP_OWNER, OWNER_CHAT);
    staffLink = await linkChat(deps, SHOP_STAFF, STAFF_CHAT);
    await optInNewOrders(env, staffLink);
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    time.advance(61_000);
    await resetNotify(env);
    await addStaff(env, STAFF_SUB);
    await setPolicy(env, {});
  });

  /** Початковий прохід (курсори) + події + прохід; повертає види рядків кожної прив'язки. */
  async function kindsAfter(events: (at: Date) => Promise<unknown>) {
    const t0 = nextDay();
    await pass(env, "production", t0);
    await events(plus(t0, MIN_MS));
    await pass(env, "production", plus(t0, 2 * MIN_MS));
    const rows = await outbox(env);
    const kinds = (linkId: string) => [...new Set(rows.filter((r) => r.linkId === linkId).map((r) => r.kind))].sort();
    return { owner: kinds(ownerLink), staff: kinds(staffLink), rows };
  }

  async function everything(at: Date) {
    await insertOrder(env, { createdAt: at });
    await insertStockAlert(env, { at });
    await insertReceipt(env, { at });
    const o = await insertOrder(env, { createdAt: plus(at, -DAY_MS), status: "delivered" });
    await insertRefund(env, o.id, { fetchedAt: at });
    await insertDeadJob(env, { at });
  }

  it("by role: staff never get refunds or system errors; the owner gets every type", async () => {
    const { owner, staff } = await kindsAfter(everything);
    expect(owner).toEqual(["low_stock", "new_order", "production_ready", "refund", "system_error"]);
    // picking_card (комплектація): працівник із packing.perform отримує картку нового оплаченого замовлення; власник — типово ні.
    expect(staff).toEqual(["low_stock", "new_order", "picking_card", "production_ready"]);
  });

  it("the «staff linked Telegram» event (link_event) is queued for the owner only", async () => {
    const STAFF2 = "9100000777";
    await addStaff(env, STAFF2);
    const d2 = makeDeps(env, { mode: "production", transport: new RecordingTransport(), now: time.now, ownerIds: OWNER_IDS });
    const actor = { ...SHOP_STAFF, id: `shopify:${STAFF2}` };
    const newLink = await linkChat(d2, actor, "700300077");
    const rows = await env.handle.db.select().from(messengerOutbox).where(eq(messengerOutbox.kind, "link_event"));
    expect(rows.map((r) => [r.linkId, r.dedupeKey])).toEqual([[ownerLink, `link:${newLink}`]]);
    expect(rows[0]!.payload).toEqual({ linkId: newLink, role: "staff", event: "linked" });
    await disableLink(env.ctx(OWNER), newLink);
  });

  it("by permission: staff without warehouse.view get no low-stock and no production notifications", async () => {
    await addStaff(env, STAFF_SUB, { revoke: ["warehouse.view"] });
    const { owner, staff } = await kindsAfter(everything);
    expect(owner).toContain("low_stock");
    // Картка комплектації залежить від packing.perform, а не від warehouse.view.
    expect(staff).toEqual(["new_order", "picking_card"]);
  });

  it("a type switched off in the link's settings → nothing of that type for that link (others unaffected)", async () => {
    const version = async () => (await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, ownerLink)))[0]!.version;
    await updateNotificationPrefs({ ...env.ctx(SHOP_OWNER), now: time.now }, ownerLink, { enabled: { new_order: false } }, { expectedVersion: await version() });
    const { owner, staff } = await kindsAfter(async (at) => {
      await insertOrder(env, { createdAt: at });
    });
    expect(owner).toEqual([]);
    expect(staff).toEqual(["new_order", "picking_card"]);
    await updateNotificationPrefs({ ...env.ctx(SHOP_OWNER), now: time.now }, ownerLink, { enabled: { new_order: true } }, { expectedVersion: await version() });
  });

  it("a link disabled by the owner: no new rows; rows queued before → skipped «link_inactive» (journal «ignored», no text)", async () => {
    const t0 = nextDay();
    await pass(env, "production", t0);
    await insertOrder(env, { createdAt: plus(t0, MIN_MS) });
    await pass(env, "production", plus(t0, 2 * MIN_MS));
    // Працівнику — нове замовлення й картка комплектації (picking_card).
    expect((await outbox(env, { linkId: staffLink })).map((r) => [r.kind, r.status])).toEqual([
      ["new_order", "pending"],
      ["picking_card", "pending"],
    ]);
    await disableLink(env.ctx(OWNER), staffLink);
    try {
      await insertOrder(env, { createdAt: plus(t0, 3 * MIN_MS) });
      await pass(env, "production", plus(t0, 4 * MIN_MS));
      expect(await outbox(env, { linkId: staffLink })).toHaveLength(2);
      const transport = new RecordingTransport();
      const r = await send(env, "production", plus(t0, 5 * MIN_MS), transport);
      const staffRows = await outbox(env, { linkId: staffLink });
      expect(staffRows.map((x) => [x.status, x.errorCode])).toEqual([
        ["skipped", "link_inactive"],
        ["skipped", "link_inactive"],
      ]);
      expect(transport.sent(STAFF_CHAT)).toHaveLength(0);
      expect(transport.sent(OWNER_CHAT).length).toBeGreaterThan(0);
      expect(r.skipped).toBe(2);
      const journal = await env.handle.db.select().from(messengerJournal).where(eq(messengerJournal.kind, "notification"));
      const skipped = journal.find((j) => j.targetId === staffRows[0]!.id)!;
      expect(skipped).toMatchObject({ action: "notify.new_order", outcome: "ignored", targetType: "outbox", linkId: staffLink });
    } finally {
      await enableLink(env.ctx(OWNER), staffLink);
    }
  });

  it("an inactive staff member (staff_members.active = false): nothing queued; queued rows → skipped «actor_inactive»", async () => {
    const t0 = nextDay();
    await pass(env, "production", t0);
    await insertOrder(env, { createdAt: plus(t0, MIN_MS) });
    await pass(env, "production", plus(t0, 2 * MIN_MS));
    await addStaff(env, STAFF_SUB, { active: false });
    await insertOrder(env, { createdAt: plus(t0, 3 * MIN_MS) });
    await pass(env, "production", plus(t0, 4 * MIN_MS));
    // Нове замовлення й картка комплектації першого замовлення; другого — нічого (працівник вимкнений).
    expect(await outbox(env, { linkId: staffLink })).toHaveLength(2);
    await send(env, "production", plus(t0, 5 * MIN_MS), new RecordingTransport());
    expect((await outbox(env, { linkId: staffLink })).map((x) => [x.status, x.errorCode])).toEqual([
      ["skipped", "actor_inactive"],
      ["skipped", "actor_inactive"],
    ]);
  });

  it("bot policy: enabled = false → nothing queued and nothing sent (pending → skipped); allowStaff = false → staff skipped", async () => {
    const t0 = nextDay();
    await pass(env, "production", t0);
    await insertOrder(env, { createdAt: plus(t0, MIN_MS) });
    await pass(env, "production", plus(t0, 2 * MIN_MS));
    // Власнику й працівнику — нове замовлення, працівнику ще картка комплектації.
    expect(await outbox(env)).toHaveLength(3);
    await setPolicy(env, { enabled: false });
    await insertOrder(env, { createdAt: plus(t0, 3 * MIN_MS) });
    const off = await pass(env, "production", plus(t0, 4 * MIN_MS));
    expect(off.recipients).toBe(0);
    expect(off.total).toBe(0);
    const transport = new RecordingTransport();
    await send(env, "production", plus(t0, 5 * MIN_MS), transport);
    expect(transport.deliveries).toHaveLength(0);
    expect((await outbox(env)).map((x) => [x.status, x.errorCode])).toEqual([
      ["skipped", "bot_disabled"],
      ["skipped", "bot_disabled"],
      ["skipped", "bot_disabled"],
    ]);
    // Події, що сталися, поки бот вимкнено, не надсилаються й після ввімкнення.
    await setPolicy(env, { enabled: true, allowStaff: false });
    await pass(env, "production", plus(t0, 6 * MIN_MS));
    expect(await outbox(env)).toHaveLength(3);
    await insertOrder(env, { createdAt: plus(t0, 7 * MIN_MS) });
    await pass(env, "production", plus(t0, 8 * MIN_MS));
    const fresh = (await outbox(env)).filter((x) => x.status === "pending");
    expect(fresh.map((x) => x.linkId)).toEqual([ownerLink]);
  });

  it("no deliverable address (production without TELEGRAM_BOT_TOKEN): nothing queued, cursors move — no flood once the token appears", async () => {
    const t0 = nextDay();
    await pass(env, "production", t0);
    await insertOrder(env, { createdAt: plus(t0, MIN_MS) });
    const noToken = await runNotifyPass({ ctx: { ...env.ctx(SYSTEM_ACTOR), mode: "production" }, ownerIds: OWNER_IDS, now: plus(t0, 20 * MIN_MS), dailyReports: false });
    expect(process.env.TELEGRAM_BOT_TOKEN ?? "").toBe("");
    expect(noToken.recipients).toBe(0);
    expect(await outbox(env)).toHaveLength(0);
    expect((await readCursor(env.handle.db, "orders"))!.getTime()).toBe(plus(t0, 20 * MIN_MS).getTime());
    expect((await pass(env, "production", plus(t0, 21 * MIN_MS))).total).toBe(0);
  });

  it("a link created after the event does not receive it (no history for new links)", async () => {
    const t0 = nextDay();
    await pass(env, "production", t0);
    const before = await insertOrder(env, { createdAt: plus(t0, MIN_MS) });
    // Прив'язка «з'явилася» о t0+90 с (пізніше за подію).
    await env.handle.db.update(messengerLinks).set({ linkedAt: plus(t0, 90_000) }).where(eq(messengerLinks.id, staffLink));
    await pass(env, "production", plus(t0, 2 * MIN_MS));
    expect((await outbox(env)).map((r) => [r.linkId, r.dedupeKey])).toEqual([[ownerLink, `new_order:${before.id}`]]);
  });
});
