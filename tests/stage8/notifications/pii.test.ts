/**
 * Етап 8 (S8-3A): МАЄ / НІКОЛИ §5.6 — у сповіщеннях НЕМАЄ персональних даних (docs/stage8-design.md §5.6, §10).
 * Повне демо з ВИГАДАНИМИ даними (етапи 1–7 + фінанси етапу 6), PGlite (і PostgreSQL з TEST_DATABASE_URL). Курсори
 * джерел відсунуто в минуле: сповіщення будуються з УСІЄЇ історії демо (замовлення, проблеми, затримки, повернення,
 * попередження складу, надходження, повернення коштів) + вигадані події видів, яких у демо немає (помилки накладних,
 * критичні помилки, результат масової операції, подія прив'язки, щоденний звіт). Кожне надіслане повідомлення (uk і en)
 * і кожен payload черги перевіряються: жодного імені, адреси, міста, індексу, телефону, email, нотатки покупця, номера
 * накладної / трек-номера, вільного тексту перевізника (помилки, події, проблеми), імені виробника / приймальника партії.
 */
import { and, eq, isNotNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  issues,
  jobs,
  messengerCursors,
  messengerLinks,
  messengerOutbox,
  orderReturns,
  orders,
  productionBatches,
  productionReceipts,
  shipmentEvents,
  shipments,
  shipmentTrackingEvents,
} from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { NOTIFICATION_SOURCES, OUTBOX_KINDS } from "~/modules/messenger/constants";
import { runNotifyPass } from "~/modules/messenger/notifications/notify.server";
import { runMonitoringDetector } from "~/modules/monitoring/detector.server";
import { sendOutboxBatch } from "~/modules/messenger/notifications/sender.server";
import { updateNotificationPrefs } from "~/modules/messenger/notifications/prefs.server";
import { esc } from "~/modules/messenger/render";
import type { TestEnv } from "../../helpers";
import { createFinanceDemoEnv, disableFinanceDemoSeed } from "../../stage6/demo/helpers";
import { DEMO_OWNER, DEMO_STAFF, OWNER_IDS, linkChat, makeDeps } from "../core/helpers";
import { DAY_MS, FICTIONAL_PII, MIN_MS, RecordingTransport, insertBotBulk, insertDeadJob, insertIssue, insertOrder, insertShipment, plus, sentHtml, optInNewOrders } from "./helpers";

const OWNER_CHAT = "sim-pii-owner-1";
const STAFF_CHAT = "sim-pii-staff-1";

describe("notifications carry no personal data (§5.6)", () => {
  let env: TestEnv;
  let ownerLink = "";
  let staffLink = "";
  const transport = new RecordingTransport();
  const now = new Date(Date.now() + 5 * MIN_MS);

  beforeAll(async () => {
    env = await createFinanceDemoEnv();
    const db = env.handle.db;
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    ownerLink = await linkChat(deps, DEMO_OWNER, OWNER_CHAT);
    staffLink = await linkChat(deps, DEMO_STAFF, STAFF_CHAT); // → подія link_event власнику
    await optInNewOrders(env, staffLink);
    await db.update(messengerLinks).set({ locale: "en" }).where(eq(messengerLinks.id, staffLink));
    await db.update(messengerLinks).set({ linkedAt: new Date("2000-01-01T00:00:00Z") });
    const v = (await db.select().from(messengerLinks).where(eq(messengerLinks.id, ownerLink)))[0]!.version;
    await updateNotificationPrefs(env.ctx(DEMO_OWNER), ownerLink, { dailyReportTime: "00:00" }, { expectedVersion: v });

    // Вигадані події видів, яких у демо немає, — на ДЕМО-замовленнях (їхні персональні дані — у переліку заборонених).
    const seeded = await db.select({ id: orders.id }).from(orders).where(eq(orders.status, "delivered")).limit(3);
    const extra = await insertOrder(env, { createdAt: plus(now, -2 * MIN_MS) });
    const targets = [...seeded.map((s) => s.id), extra.id];
    for (const [i, orderId] of targets.entries()) {
      const failed = await insertShipment(env, orderId, { status: "failed", at: plus(now, -MIN_MS), events: [i % 2 ? "rejected" : "not_created"] });
      await insertIssue(env, orderId, { code: "CARRIER_UNAVAILABLE", severity: "warning", shipmentId: failed, createdAt: plus(now, -MIN_MS), params: { carrier: "Test", message: "carrier said: Hoffmann not reachable" } });
      await insertIssue(env, orderId, { code: "POSTAL_CODE_INVALID", createdAt: plus(now, -MIN_MS), params: { value: "10115" } });
    }
    // Затримка: вигадане й демо-замовлення без накладної понад 48 год.
    await insertOrder(env, { createdAt: plus(now, -4 * DAY_MS), placedAt: plus(now, -3 * DAY_MS) });
    const [paid] = await db.select({ id: orders.id }).from(orders).where(eq(orders.status, "paid")).limit(1);
    if (paid) await db.update(orders).set({ placedAt: plus(now, -3 * DAY_MS) }).where(eq(orders.id, paid.id));
    await insertDeadJob(env, { at: plus(now, -MIN_MS) });
    await insertBotBulk(env, { linkId: ownerLink, actorId: DEMO_OWNER.id, actorRole: "owner", finishedAt: plus(now, -MIN_MS) });

    // Контроль доставки: прохід детектора (замовлення без накладної понад 48 год → проблема MONITOR_NO_WAYBILL →
    // зведення problem_alert власнику; щоденний короткий звіт — разом із фінансовим, час 00:00).
    await runMonitoringDetector({ ...env.ctx(SYSTEM_ACTOR), now: () => now });
    // Уся історія демо — у вікні джерел (курсори в минулому).
    for (const source of NOTIFICATION_SOURCES) {
      await db.insert(messengerCursors).values({ source, cursorAt: new Date("2000-01-01T00:00:00Z") }).onConflictDoUpdate({ target: messengerCursors.source, set: { cursorAt: new Date("2000-01-01T00:00:00Z") } });
    }
    await runNotifyPass({ ctx: { ...env.ctx(SYSTEM_ACTOR), now: () => now }, ownerIds: OWNER_IDS, now, deliverable: () => true });
    for (let i = 0; i < 60; i++) {
      const r = await sendOutboxBatch({ db, mode: "demo", ownerIds: OWNER_IDS, now: () => now, transportFor: () => transport });
      if (r.claimed === 0) break;
    }
  }, 400_000);
  afterAll(async () => {
    disableFinanceDemoSeed();
    await env?.close();
  });

  /** Заборонені рядки: персональні дані замовлень, номери накладних / трек-номери, вільний текст перевізника, імена. */
  async function forbidden(): Promise<string[]> {
    const db = env.handle.db;
    const out = new Set<string>();
    const add = (v: unknown, min = 4) => {
      if (typeof v !== "string") return;
      const s = v.trim();
      if (s.length >= min) out.add(s);
    };
    for (const o of await db.select().from(orders)) {
      for (const v of [o.email, o.contactPhone, o.shipFirstName, o.shipLastName, o.shipCompany, o.shipAddress1, o.shipAddress2, o.shipCity, o.shipProvince, o.shipPhone, o.note]) add(v);
      // Індекси: лише довші за 4 символи (коротші збігаються з частинами номерів / сум).
      add(o.shipPostalCode, 5);
    }
    for (const s of await db.select().from(shipments)) for (const v of [s.waybillNumber, s.trackingNumber, s.carrierStatusText, s.lastError]) add(v, 6);
    for (const e of await db.select().from(shipmentEvents)) add(e.message, 6);
    for (const e of await db.select().from(shipmentTrackingEvents)) for (const v of [e.description, e.location]) add(v, 6);
    for (const i of await db.select().from(issues)) for (const v of Object.values(i.params ?? {})) add(String(v), 6);
    for (const b of await db.select().from(productionBatches)) for (const v of [b.manufacturer, b.notes]) add(v, 6);
    for (const r of await db.select().from(productionReceipts)) for (const v of [r.receivedByName, r.note]) add(v, 6);
    for (const r of await db.select().from(orderReturns).where(isNotNull(orderReturns.reasonNote))) add(r.reasonNote, 6);
    for (const j of await db.select().from(jobs).where(isNotNull(jobs.lastError))) add(j.lastError, 6);
    for (const v of Object.values(FICTIONAL_PII)) add(v);
    return [...out];
  }

  it("every kind was produced and sent (uk to the owner, en to the staff member)", async () => {
    const rows = await env.handle.db.select().from(messengerOutbox);
    const sentKinds = new Set(rows.filter((r) => r.status === "sent").map((r) => r.kind));
    // Види, джерела яких — ще заглушки спільної основи: пакет, що реалізує вид, прибирає його звідси (і має показати тут,
    // що його повідомлення без персональних даних).
    const PENDING_KINDS = new Set<string>([]);
    expect([...sentKinds].sort()).toEqual(OUTBOX_KINDS.filter((k) => !PENDING_KINDS.has(k)).sort());
    expect(rows.filter((r) => r.status !== "sent").map((r) => [r.kind, r.status, r.errorCode])).toEqual([]);
    expect(sentHtml(transport, OWNER_CHAT).length).toBeGreaterThan(5);
    expect(sentHtml(transport, STAFF_CHAT).length).toBeGreaterThan(3);
    expect(sentHtml(transport, STAFF_CHAT).join("\n")).toContain("New order");
  });

  it("no rendered notification contains any personal data, waybill / tracking number or carrier free text", async () => {
    const html = [...sentHtml(transport, OWNER_CHAT), ...sentHtml(transport, STAFF_CHAT)];
    const buttons = transport.sent().flatMap((a) => (a.kind === "message" && a.buttons ? a.buttons.flat().map((b) => `${b.text} ${b.callback ?? ""} ${b.url ?? ""}`) : []));
    // Фото товарів (картка комплектації; окреме фото або альбом): підписи й адреси — теж лише каталог.
    const photos = transport
      .sent()
      .flatMap((a) => (a.kind === "photo" ? [a.caption ?? "", a.url] : a.kind === "album" ? a.photos.flatMap((p) => [p.caption ?? "", p.url]) : []));
    const all = [...html, ...buttons, ...photos].join("\n");
    const leaks = (await forbidden()).filter((v) => all.includes(v) || all.includes(esc(v)));
    expect(leaks).toEqual([]);
    expect(all.length).toBeGreaterThan(1000);
  });

  it("no outbox payload stores personal data either (only ids, numbers, codes, counts; amounts — owner kinds)", async () => {
    const rows = await env.handle.db.select().from(messengerOutbox);
    const json = rows.map((r) => JSON.stringify(r.payload)).join("\n");
    expect((await forbidden()).filter((v) => json.includes(v))).toEqual([]);
    const staffKinds = new Set(rows.filter((r) => r.linkId === staffLink).map((r) => r.kind));
    for (const k of ["refund", "daily_finance_report", "system_error", "link_event"]) expect(staffKinds.has(k as never), k).toBe(false);
    // Суми — лише у видах власника.
    const withAmounts = rows.filter((r) => /"(amount|turnover|profitFact)"/.test(JSON.stringify(r.payload))).map((r) => r.kind);
    expect(new Set(withAmounts)).toEqual(new Set(["refund", "daily_finance_report"]));
    expect(rows.filter((r) => r.kind === "daily_finance_report" || r.kind === "refund").every((r) => r.linkId === ownerLink)).toBe(true);
    expect(await env.handle.db.select().from(messengerOutbox).where(and(eq(messengerOutbox.linkId, staffLink), eq(messengerOutbox.kind, "refund")))).toHaveLength(0);
  });
});
