/**
 * Контроль проблем: розділ бота «🚨 Проблеми» (простір pr, screens/problems.server.ts) — через СПРАВЖНЄ ядро й симулятор
 * (демо, PGlite; вигадані замовлення #1001…); робочий режим — RecordingTransport і вигаданий працівник Shopify:
 * - pr:m — підсумок за пріоритетами з кнопками переліків; pr:l — перелік від найвищого пріоритету з причиною й значеннями;
 * - pr:i — картка: пріоритет, категорія, замовлення (номер · країна · статус), причина, останні 3 події історії (час за
 *   Києвом, хто, примітка), кнопки «✅ Вирішено» і «📦 Картка замовлення»;
 * - «✅ Вирішено» → підтвердження (messenger_confirmations) → «Підтвердити» → resolveProblem (той самий сервіс, що сторінка):
 *   історія «Вирішено» з користувачем бота, журнал дій; друге підтвердження → «вже закрито», без другої події;
 * - код, що закривається виправленням даних, — без кнопки; підроблене :ok → «не можна закрити», підтвердження немає;
 * - працівник: помилка інтеграції — без кнопки (потрібен settings.manage), сервіс теж відмовляє; комплектацію — закриває;
 * - робочий режим: без problems.view — «Немає прав»; без orders.edit — без кнопки й без підтвердження; права відкликано між
 *   підтвердженням і «Підтвердити» — відмова сервера, проблема лишається відкритою.
 * Без персональних даних у жодному повідомленні (expectNoPii).
 */
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, issueEvents, issues, messengerConfirmations, messengerJournal } from "~/db/schema";
import { ForbiddenError, SYSTEM_ACTOR } from "~/domain/permissions";
import { processInbound } from "~/modules/messenger/core.server";
import { formatDateKyiv } from "~/modules/messenger/render";
import type { OutAction } from "~/modules/messenger/types";
import { resolveProblem } from "~/modules/problems/actions.server";
import { addIssueEvents } from "~/modules/problems/history.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import {
  DEMO_OWNER,
  DEMO_STAFF,
  RecordingTransport,
  SHOP_STAFF,
  STAFF_SUB,
  addStaff,
  envelope,
  ev,
  joined,
  linkChat,
  makeDeps,
  setPolicy,
} from "../../stage8/core/helpers";
import { buttonsOf, expectNoPii, harness, plain, type BotChat, type OrdersHarness, type SimOut } from "../../stage8/orders/helpers";
import { DAY, HOUR } from "./helpers";

const MIN = 60 * 1000;

interface Fixtures {
  customs: string;
  integration: string;
  picking: string;
  postal: string;
  noWaybill: string;
  order1001: string;
  order1002: string;
  /** Час коментаря працівника в історії проблеми «митниця» (для перевірки часу за Києвом). */
  commentAt: Date;
}

/**
 * П'ять відкритих проблем (інших немає): дві критичні (митниця #1001 — рівень 3; Shopify — помилка інтеграції), одна висока
 * (комплектація #1004), дві звичайні (індекс #1003 — помилка перевірки; без накладної #1002). Історія «митниці» — 4 події.
 */
async function seedProblems(env: TestEnv, now: Date): Promise<Fixtures> {
  const db = env.handle.db;
  await db.delete(issues);
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const [order1001, order1002, order1003, order1004] = await Promise.all(["#1001", "#1002", "#1003", "#1004"].map((n) => env.orderId(n)));
  const insert = async (values: typeof issues.$inferInsert) => (await db.insert(issues).values(values).returning({ id: issues.id }))[0]!.id;
  const customs = await insert({
    orderId: order1001!,
    code: "MONITOR_CUSTOMS_STUCK",
    severity: "warning",
    priority: 3,
    level: 3,
    params: { days: 9, threshold: 3 },
    fingerprint: `monitor:MONITOR_CUSTOMS_STUCK:${order1001}`,
    lastSeenAt: ago(HOUR),
    createdAt: ago(5 * DAY),
  });
  const integration = await insert({
    code: "INTEGRATION_ERROR",
    severity: "error",
    priority: 3,
    level: 1,
    params: { count: 4, threshold: 3, lastAt: ago(HOUR).toISOString() },
    fingerprint: "monitor:INTEGRATION_ERROR:shopify",
    lastSeenAt: ago(HOUR),
    createdAt: ago(2 * HOUR),
  });
  const picking = await insert({
    orderId: order1004!,
    code: "PICKING_ITEM_MISSING",
    severity: "warning",
    params: {},
    fingerprint: `${order1004}:PICKING_ITEM_MISSING:1`,
    createdAt: ago(3 * HOUR),
  });
  const postal = await insert({
    orderId: order1003!,
    code: "POSTAL_CODE_INVALID",
    severity: "error",
    field: "shipping.postalCode",
    params: {},
    fingerprint: `${order1003}:POSTAL_CODE_INVALID:1`,
    createdAt: ago(DAY),
  });
  const noWaybill = await insert({
    orderId: order1002!,
    code: "MONITOR_NO_WAYBILL",
    severity: "warning",
    priority: 1,
    level: 1,
    params: { hours: 30, threshold: 24 },
    fingerprint: `monitor:MONITOR_NO_WAYBILL:${order1002}`,
    lastSeenAt: ago(HOUR),
    createdAt: ago(6 * HOUR),
  });
  const commentAt = ago(DAY + 30 * MIN);
  await addIssueEvents(db, [
    { issueId: customs, orderId: order1001!, type: "opened", actor: SYSTEM_ACTOR, params: { level: 1, value: 4, threshold: 3, unit: "d" }, at: ago(5 * DAY) },
    { issueId: customs, orderId: order1001!, type: "worsened", actor: SYSTEM_ACTOR, params: { level: 3, previousLevel: 1, value: 9, threshold: 3, unit: "d" }, at: ago(2 * DAY) },
    { issueId: customs, orderId: order1001!, type: "comment", actor: DEMO_STAFF, note: "Чекаємо відповіді митниці", at: commentAt },
    { issueId: customs, orderId: order1001!, type: "notified", actor: SYSTEM_ACTOR, params: { level: 3 }, at: ago(DAY) },
    { issueId: noWaybill, orderId: order1002!, type: "opened", actor: SYSTEM_ACTOR, params: { level: 1, value: 30, threshold: 24, unit: "h" }, at: ago(6 * HOUR) },
  ]);
  return { customs, integration, picking, postal, noWaybill, order1001: order1001!, order1002: order1002!, commentAt };
}

const issueRow = async (env: TestEnv, id: string) => (await env.handle.db.select().from(issues).where(eq(issues.id, id)))[0]!;
const eventsOf = async (env: TestEnv, id: string) => env.handle.db.select().from(issueEvents).where(eq(issueEvents.issueId, id)).orderBy(issueEvents.createdAt);
const confirmationsOf = async (env: TestEnv, action = "problem.resolve") =>
  env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.action, action));

/** Id підтвердження з кнопки «Підтвердити» (cf:y:<id>). */
function yesOf(m: Pick<SimOut, "buttons" | "html">): string {
  const data = m.buttons.flat().find((b) => b.callback?.startsWith("cf:y:"))?.callback;
  expect(data, plain(m.html)).toBeDefined();
  return data!.split(":")[2]!;
}

describe("bot «🚨 Problems» (demo)", () => {
  let env: TestEnv;
  let h: OrdersHarness;
  let owner: BotChat;
  let staff: BotChat;
  let fx: Fixtures;

  beforeAll(async () => {
    env = await createTestEnv();
    await setPolicy(env, { personalData: "on_request", allowStaff: true });
    h = harness(env);
    owner = await h.link(DEMO_OWNER, "sim-pr-owner");
    staff = await h.link(DEMO_STAFF, "sim-pr-staff");
    fx = await seedProblems(env, h.time.now());
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(() => {
    h.time.advance(61_000);
  });

  it("pr:m — summary by priority with list buttons; pr:l — ordered by priority with the reason and values; no personal data", async () => {
    await owner.tap("pr:m", null);
    const summary = await owner.latest();
    const text = plain(summary.html);
    expect(text).toContain("🚨 Проблеми");
    expect(text).toContain("Відкритих проблем: 5");
    expect(text).toContain("🔴 Критично: 2");
    expect(text).toContain("🟠 Високий: 1");
    expect(text).toContain("🟡 Звичайний: 2");
    expect(text).not.toContain("Низький");
    expect(text).toContain("З них помилок інтеграцій: 1");
    const data = buttonsOf(summary).map(([, d]) => d);
    expect(data).toEqual(expect.arrayContaining(["pr:l:3:0", "pr:l:2:0", "pr:l:1:0", "pr:l:all:0"]));
    expect(data).not.toContain("pr:l:0:0");
    expectNoPii(summary.html, "summary");

    await owner.tap("pr:l:all:0");
    const list = await owner.latest();
    const lines = plain(list.html).split("\n");
    expect(plain(list.html)).toContain("Усього: 5");
    const rows = lines.filter((l) => /^[🔴🟠🟡⚪]/u.test(l));
    expect(rows).toEqual([
      "🔴 #1001 · DE — Довго на митниці: на митниці 9 дн. (поріг 3 дн.)",
      "🔴 Помилка інтеграції: Shopify: збоїв — 4 за 6 год (поріг 3)",
      "🟠 #1004 · FR — Немає товару для комплектації",
      "🟡 #1003 · GB — Неправильний формат індексу",
      "🟡 #1002 · PL — Оплачене без накладної: оплачено 30 год тому, накладної немає (поріг 24 год)",
    ]);
    // Кнопка кожної проблеми — картка (pr:i:<id>), у тому самому порядку.
    const issueButtons = buttonsOf(list).filter(([, d]) => d.startsWith("pr:i:"));
    expect(issueButtons.map(([, d]) => d)).toEqual([fx.customs, fx.integration, fx.picking, fx.postal, fx.noWaybill].map((id) => `pr:i:${id}`));
    expect(issueButtons[0]![0]).toBe("🔴 #1001");
    expectNoPii(list.html, "list");
    expectNoPii(JSON.stringify(list.buttons), "list buttons");

    // Лише критичні.
    await owner.tap("pr:l:3:0");
    const critical = plain((await owner.latest()).html);
    expect(critical).toContain("🚨 Проблеми · Критично");
    expect(critical).toContain("Усього: 2");
    expect(critical).not.toContain("#1002");
    // Невідомий пріоритет — застаріла кнопка, без запиту до бази.
    expect((await owner.tap("pr:l:7:0", null)).outcome).toBe("invalid");
  });

  it("pr:i — card: priority, category, order, reason, the last 3 history lines (Kyiv time, who, note); ✅ Resolved and the order card", async () => {
    await owner.tap(`pr:i:${fx.customs}`, null);
    const m = await owner.latest();
    const text = plain(m.html);
    expect(text).toContain("Довго на митниці");
    expect(text).toContain("Пріоритет: 🔴 Критично");
    expect(text).toContain("Категорія: Доставка");
    expect(text).toMatch(/Замовлення: #1001 · DE · \S/u);
    expect(text).toContain("Причина: на митниці 9 дн. (поріг 3 дн.)");
    expect(text).toContain("Історія:");
    // Останні 3 події (від старіших до новіших); «Виявлено» (найстаріша, 4-та) — не показано.
    expect(text).toContain("Погіршилось · Система");
    expect(text).toContain(`${formatDateKyiv(fx.commentAt, "uk")} · Коментар · Demo Staff · Чекаємо відповіді митниці`);
    expect(text).toContain("Сповіщено · Система");
    expect(text).not.toContain("Виявлено · Система");
    expect(text.indexOf("Погіршилось")).toBeLessThan(text.indexOf("Сповіщено ·"));
    expect(buttonsOf(m)).toEqual(
      expect.arrayContaining([
        ["✅ Вирішено", `pr:i:${fx.customs}:ok`],
        ["📦 Картка замовлення", `o:c:${fx.order1001}`],
      ]),
    );
    expectNoPii(m.html, "card");

    // Помилка інтеграції: без замовлення, категорія «Система», причина з кількістю збоїв.
    await owner.tap(`pr:i:${fx.integration}`, null);
    const integ = await owner.latest();
    expect(plain(integ.html)).toContain("Категорія: Система");
    expect(plain(integ.html)).toContain("Причина: Shopify: збоїв — 4 за 6 год (поріг 3)");
    expect(buttonsOf(integ).map(([, d]) => d)).toContain(`pr:i:${fx.integration}:ok`); // власник має settings.manage
    expect(buttonsOf(integ).some(([, d]) => d.startsWith("o:c:"))).toBe(false);

    // Невідомий / неправильний id.
    await owner.tap("pr:i:00000000-0000-4000-8000-000000000000", null);
    expect(plain((await owner.latest()).html)).toContain("Проблему не знайдено");
    expect((await owner.tap("pr:i:not-a-uuid", null)).outcome).toBe("invalid");
  });

  it("the card masks the waybill number in the help text unless personal data is shown on request (audit finding)", async () => {
    const order1005 = (await env.orderId("#1005"))!;
    const [row] = await env.handle.db
      .insert(issues)
      .values({
        orderId: order1005,
        code: "CARRIER_SHIPMENT_DELETED",
        severity: "error",
        params: { carrier: "Nova Post", waybill: "20450000987654" },
        fingerprint: `${order1005}:CARRIER_SHIPMENT_DELETED:`,
      })
      .returning({ id: issues.id });
    try {
      await setPolicy(env, { personalData: "off", allowStaff: true });
      await owner.tap(`pr:i:${row!.id}`, null);
      const masked = plain((await owner.latest()).html);
      expect(masked).toContain("накладну •••7654 видалено");
      expect(masked).not.toContain("20450000987654");

      await setPolicy(env, { personalData: "on_request", allowStaff: true });
      await owner.tap(`pr:i:${row!.id}`, null);
      expect(plain((await owner.latest()).html)).toContain("накладну 20450000987654 видалено");
    } finally {
      await setPolicy(env, { personalData: "on_request", allowStaff: true });
      await env.handle.db.delete(issues).where(eq(issues.id, row!.id));
    }
  });

  it("✅ Resolved → confirmation → Confirm → resolveProblem: resolved by the bot user, history + audit; a second confirmation → «already closed»", async () => {
    await owner.tap(`pr:i:${fx.noWaybill}:ok`, null);
    const confirmA = await owner.last();
    expect(plain(confirmA.html)).toContain("Позначити проблему вирішеною?");
    expect(plain(confirmA.html)).toContain("#1002 — Оплачене без накладної");
    const cidA = yesOf(confirmA);
    expect(buttonsOf(confirmA).map(([, d]) => d)).toContain(`cf:n:${cidA}`);
    const [pending] = (await confirmationsOf(env)).filter((c) => c.id === cidA);
    expect(pending).toMatchObject({ status: "pending", payload: { issueId: fx.noWaybill }, actorId: "demo-owner" });
    // До підтвердження нічого не змінено.
    expect((await issueRow(env, fx.noWaybill)).status).toBe("open");
    // Друге підтвердження тієї самої дії (інше повідомлення).
    await owner.tap(`pr:i:${fx.noWaybill}:ok`, null);
    const confirmB = await owner.last();
    const cidB = yesOf(confirmB);
    expect(cidB).not.toBe(cidA);

    const r = await owner.tap(`cf:y:${cidA}`, confirmA.messageId);
    expect(r.outcome).toBe("ok");
    const done = await owner.message(confirmA.messageId);
    expect(plain(done.html)).toContain("✅ Проблему позначено вирішеною.");
    expect(buttonsOf(done).map(([, d]) => d)).toEqual([`o:c:${fx.order1002}`, `pr:i:${fx.noWaybill}`, "pr:l:all:0"]);
    expect(await issueRow(env, fx.noWaybill)).toMatchObject({ status: "resolved", resolvedBy: "demo-owner", resolution: "resolved_manually" });
    const resolvedEvents = (await eventsOf(env, fx.noWaybill)).filter((e) => e.type === "resolved");
    expect(resolvedEvents).toHaveLength(1);
    expect(resolvedEvents[0]).toMatchObject({ actorId: "demo-owner", actorName: "Demo Owner", orderId: fx.order1002, note: null });
    const [audit] = await env.handle.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "issue.resolved"), eq(auditLog.entityId, fx.noWaybill)));
    expect(audit).toMatchObject({ actorId: "demo-owner", details: { code: "MONITOR_NO_WAYBILL" } });
    expect((await confirmationsOf(env)).find((c) => c.id === cidA)).toMatchObject({ status: "done", resultCode: "resolved" });
    const [journal] = await env.handle.db
      .select()
      .from(messengerJournal)
      .where(eq(messengerJournal.action, "problem.resolve"))
      .orderBy(desc(messengerJournal.id))
      .limit(1);
    expect(journal).toMatchObject({ outcome: "ok", targetType: "order", targetId: fx.order1002, actorId: "demo-owner" });

    // Друге підтвердження: «вже закрито», без другої події історії.
    await owner.tap(`cf:y:${cidB}`, confirmB.messageId);
    expect(plain((await owner.message(confirmB.messageId)).html)).toContain("Проблему вже закрито раніше.");
    expect((await confirmationsOf(env)).find((c) => c.id === cidB)).toMatchObject({ status: "done", resultCode: "already_closed" });
    expect((await eventsOf(env, fx.noWaybill)).filter((e) => e.type === "resolved")).toHaveLength(1);

    // Картка закритої проблеми: без «Вирішено», дата закриття, подія з ім'ям користувача бота.
    await owner.tap(`pr:i:${fx.noWaybill}`, null);
    const closed = await owner.latest();
    expect(buttonsOf(closed).some(([, d]) => d.endsWith(":ok"))).toBe(false);
    expect(plain(closed.html)).toContain("Закрито:");
    expect(plain(closed.html)).toContain("Вирішено · Demo Owner");
    // Перелік відкритих — без неї.
    await owner.tap("pr:l:all:0", null);
    expect(plain((await owner.latest()).html)).toContain("Усього: 4");
    // Застаріле :ok для закритої проблеми — без нового підтвердження.
    const before = (await confirmationsOf(env)).length;
    await owner.tap(`pr:i:${fx.noWaybill}:ok`, null);
    expect(plain((await owner.latest()).html)).toContain("Цю проблему не можна закрити тут");
    expect(await confirmationsOf(env)).toHaveLength(before);
  });

  it("a code closed by fixing the data (validation) — no ✅ button; a forged :ok → «cannot close», no confirmation", async () => {
    await owner.tap(`pr:i:${fx.postal}`, null);
    const card = await owner.latest();
    expect(plain(card.html)).toContain("Неправильний формат індексу");
    expect(buttonsOf(card).some(([, d]) => d.endsWith(":ok"))).toBe(false);
    const before = (await confirmationsOf(env)).length;
    const r = await owner.tap(`pr:i:${fx.postal}:ok`, null);
    expect(r.outcome).toBe("refused");
    expect(plain((await owner.latest()).html)).toContain("Цю проблему не можна закрити тут");
    expect(await confirmationsOf(env)).toHaveLength(before);
    expect((await issueRow(env, fx.postal)).status).toBe("open");
  });

  it("staff: sees problems; INTEGRATION_ERROR — no ✅ (settings.manage), a forged :ok refused, the service refuses too; PICKING — staff resolves", async () => {
    await staff.tap("pr:l:all:0", null);
    const list = plain((await staff.latest()).html);
    expect(list).toContain("Помилка інтеграції");
    await staff.tap(`pr:i:${fx.integration}`, null);
    const card = await staff.latest();
    expect(plain(card.html)).toContain("Причина: Shopify: збоїв — 4 за 6 год (поріг 3)");
    expect(buttonsOf(card).some(([, d]) => d.endsWith(":ok"))).toBe(false);
    const before = (await confirmationsOf(env)).length;
    const r = await staff.tap(`pr:i:${fx.integration}:ok`, null);
    expect(r.outcome).toBe("refused");
    expect(plain((await staff.latest()).html)).toContain("Цю проблему не можна закрити тут");
    expect(await confirmationsOf(env)).toHaveLength(before);
    // Сервіс дії «Вирішено» (той самий, що виконує підтвердження) — відмова без settings.manage.
    await expect(resolveProblem(env.ctx(DEMO_STAFF), fx.integration)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await issueRow(env, fx.integration)).status).toBe("open");

    // Комплектація: працівник закриває через підтвердження.
    await staff.tap(`pr:i:${fx.picking}`, null);
    expect(buttonsOf(await staff.latest()).map(([, d]) => d)).toContain(`pr:i:${fx.picking}:ok`);
    await staff.tap(`pr:i:${fx.picking}:ok`, null);
    const confirm = await staff.last();
    const res = await staff.tap(`cf:y:${yesOf(confirm)}`, confirm.messageId);
    expect(res.outcome).toBe("ok");
    expect(await issueRow(env, fx.picking)).toMatchObject({ status: "resolved", resolvedBy: "demo-staff" });
    expect((await eventsOf(env, fx.picking)).at(-1)).toMatchObject({ type: "resolved", actorId: "demo-staff", actorName: "Demo Staff" });
  });

  it("the owner's confirmation cannot be pressed from the staff chat (stale), the issue stays open", async () => {
    await owner.tap(`pr:i:${fx.customs}:ok`, null);
    const confirm = await owner.last();
    const cid = yesOf(confirm);
    const r = await staff.tap(`cf:y:${cid}`, null);
    expect(r.outcome).toBe("forbidden");
    expect((await issueRow(env, fx.customs)).status).toBe("open");
    expect((await confirmationsOf(env)).find((c) => c.id === cid)).toMatchObject({ status: "pending" });
  });

  it("two problems of one order on a page: the list buttons add a short title, so they differ (E2E finding)", async () => {
    const extra = (
      await env.handle.db
        .insert(issues)
        .values({
          orderId: fx.order1001,
          code: "PICKING_ITEM_MISSING",
          severity: "warning",
          params: {},
          fingerprint: `${fx.order1001}:PICKING_ITEM_MISSING:e2e`,
          createdAt: new Date(h.time.now().getTime() - HOUR),
        })
        .returning({ id: issues.id })
    )[0]!.id;
    try {
      await owner.tap("pr:l:all:0", null);
      const list = await owner.latest();
      const byId = new Map(buttonsOf(list).map(([label, d]) => [d, label]));
      expect(byId.get(`pr:i:${fx.customs}`)).toBe("🔴 #1001 · Довго на митниці");
      expect(byId.get(`pr:i:${extra}`)).toMatch(/^\S+ #1001 · Немає товару для комп…$/u);
      // Замовлення з однією проблемою — як і раніше, лише номер.
      expect(byId.get(`pr:i:${fx.postal}`)).toBe("🟡 #1003");
      expectNoPii(JSON.stringify(list.buttons), "list buttons");
    } finally {
      await env.handle.db.delete(issues).where(eq(issues.id, extra));
    }
  });
});

describe("bot «🚨 Problems»: production staff permissions", () => {
  let env: TestEnv;
  let fx: Fixtures;
  const chat = "700008301";
  const transport = new RecordingTransport();
  const sentButtons = (actions: readonly OutAction[]) =>
    actions.flatMap((a) => (a.kind === "message" || a.kind === "edit" ? (a.buttons ?? []).flat().map((b) => b.callback ?? "") : []));

  beforeAll(async () => {
    env = await createTestEnv();
    await setPolicy(env, { personalData: "on_request", allowStaff: true });
    fx = await seedProblems(env, new Date());
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("without problems.view — «no rights» for pr:m / pr:l / pr:i / pr:i:ok; without orders.edit — card without ✅, :ok refused; rights revoked before Confirm — refused, issue open", async () => {
    const prod = makeDeps(env, { mode: "production", transport });
    await addStaff(env, STAFF_SUB, { revoke: ["problems.view"] });
    await linkChat(prod, SHOP_STAFF, chat);
    for (const data of ["pr:m", "pr:l:all:0", `pr:i:${fx.customs}`, `pr:i:${fx.customs}:ok`]) {
      transport.reset();
      const r = await processInbound(prod, envelope(chat, ev.callback(data, 7)));
      expect(r.outcome, data).toBe("forbidden");
      expect(joined(transport.sent(chat)), data).toContain("Немає прав");
    }

    // Перегляд є, змін немає (orders.edit відкликано): картка без «Вирішено»; підроблене :ok — відмова без підтвердження.
    await addStaff(env, STAFF_SUB, { revoke: ["orders.edit"] });
    transport.reset();
    expect((await processInbound(prod, envelope(chat, ev.callback(`pr:i:${fx.customs}`, 7)))).outcome).toBe("ok");
    expect(sentButtons(transport.sent(chat))).not.toContain(`pr:i:${fx.customs}:ok`);
    expect(sentButtons(transport.sent(chat))).toContain(`o:c:${fx.order1001}`);
    transport.reset();
    expect((await processInbound(prod, envelope(chat, ev.callback(`pr:i:${fx.customs}:ok`, 7)))).outcome).toBe("refused");
    expect(joined(transport.sent(chat))).toContain("Цю проблему не можна закрити тут");
    expect(await confirmationsOf(env)).toHaveLength(0);

    // Права повернуто → підтвердження; між підтвердженням і «Підтвердити» orders.edit відкликано → відмова сервера.
    await addStaff(env, STAFF_SUB);
    transport.reset();
    expect((await processInbound(prod, envelope(chat, ev.callback(`pr:i:${fx.customs}:ok`, 7)))).outcome).toBe("confirmation_required");
    const yes = sentButtons(transport.sent(chat)).find((d) => d.startsWith("cf:y:"));
    expect(yes).toBeDefined();
    await addStaff(env, STAFF_SUB, { revoke: ["orders.edit"] });
    transport.reset();
    expect((await processInbound(prod, envelope(chat, ev.callback(yes!, 8)))).outcome).toBe("forbidden");
    expect(joined(transport.sent(chat))).toContain("Немає прав");
    const [row] = await confirmationsOf(env);
    expect(row).toMatchObject({ status: "cancelled", resultCode: "forbidden" });
    expect((await issueRow(env, fx.customs)).status).toBe("open");
    expect((await eventsOf(env, fx.customs)).some((e) => e.type === "resolved")).toBe(false);
  });
});
