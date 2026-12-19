/**
 * Джерело «monitoring»: сповіщення власнику про проблеми центру «Проблеми» (problem_alert, одне зведення на прохід —
 * відправник групує всі рядки проходу в одне повідомлення). Без персональних даних: номер замовлення, країна, код,
 * пріоритет, рівень, значення й поріг (год / дн. / кількість збоїв).
 *
 * Джерело описує СТАН, а не журнал подій: кожен прохід бере відкриті проблеми, про які власника ще не сповіщено або
 * сповіщено з меншим рівнем, чи повтор яких настав:
 *  - new      — сповіщення ще не було (notified_at порожній): нова або знову відкрита проблема;
 *  - worse    — рівень вищий, ніж у останньому сповіщенні (notified_level);
 *  - repeat   — проблема відкрита без погіршення довше за monitoring.renotifyHours від останнього сповіщення;
 *  - resolved — лише INTEGRATION_ERROR: збій минув (детектор закрив проблему автоматично, auto_resolved) і власника про
 *    нього СПОВІЩАЛИ (notified_at є) — ОДНЕ повідомлення «знову працює» (позначка: notified_level = 0 + подія історії
 *    «notified» зі зміною resolved), не пізніше RECOVERY_WINDOW_HOURS після закриття. Закрита людиною — без повідомлення.
 * Після постановки в чергу (notify.server.ts → markMonitoringNotified) — notified_at / notified_level і подія історії
 * «notified»; до позначки (збій між чергою й позначкою) повторний прохід дає ТІ САМІ ключі дедуплікації
 * (`monitor:<проблема>:<рівень>:<n|w|r|s>:<момент>`) — рядок черги не дублюється. Позначка — лише поки проблема ще чекає
 * сповіщення (паралельний прохід другого екземпляра не пише другу подію й не відкочує рівень).
 * Курсор джерела вибірку не обмежує (стан, а не журнал); сторінка й добір мілісекунди межі — як у решти джерел, тож
 * курсор завжди просувається. Подія — «зараз»: щойно прив'язаний власник отримує одне зведення ще не надісланих
 * відкритих проблем (поточний стан, не історію подій), далі — лише нові, погіршені й повтори. Повідомлення про
 * відновлення — подія моменту останнього сповіщення про збій: прив'язка, створена пізніше, його не отримує.
 *
 * Коди (PROBLEM_ALERT_CODES):
 *  - факти відстеження, які відкриває сервіс відстеження / повернень, а не детектор (TRACKING_ALERT_CODES: проблема
 *    доставки від перевізника, накладну видалено у перевізника, доставку не підтверджено, посилка повернулась) — одразу й
 *    НЕЗАЛЕЖНО від monitoring.enabled (їх не відкриває й не закриває детектор);
 *  - контроль доставки (DELIVERY_MONITOR_CODES: пороги, відмова, повернення, втрата) і збої інтеграцій (INTEGRATION_ERROR)
 *    — лише з увімкненим контролем (monitoring.enabled; вимкнений — детектор не працює, проблеми «застигли»);
 *  - повідомлення комплектації (PICKING_ALERT_CODES, пріоритет щонайменше «Високий») — завжди;
 *  - замовлення скасовано після пакування (PACKING_ALERT_CODES) — завжди й одразу, за будь-якого пріоритету.
 * Пріоритет — той самий, що в центрі проблем (effectivePrioritySql). Мінімальний пріоритет зведення
 * PROBLEM_ALERT_MIN_PRIORITY («Низький» — лише в центрі) НЕ діє для IMMEDIATE_ALERT_CODES: проблеми доставки, відмова,
 * повернення, втрата, накладна, видалена у перевізника, і збої інтеграцій надходять одразу за будь-якого пріоритету
 * (сервіс відстеження відкриває їх із серйозністю, а не з пріоритетом: DELIVERY_PROBLEM — «попередження»).
 *
 * ОДИН МАРШРУТ НА ЗБІЙ ІНТЕГРАЦІЇ (system_error ↔ INTEGRATION_ERROR, notify.server.ts → routeSystemEvents):
 *  - збій інтеграції (Shopify, перевізник, Telegram) власник, який отримує зведення проблем (problem_alert увімкнено),
 *    отримує ЛИШЕ зведенням: INTEGRATION_ERROR «нова» → «погіршилась» / «досі не вирішено» → одне «знову працює»;
 *  - system_error лишається для завдань, що не належать інтеграціям (фінанси, масові операції, детектор…), і для
 *    збоїв інтеграцій, яких зведення НЕ покриває: контроль вимкнено, власник вимкнув зведення, або поодинокий збій нижче
 *    порогу INTEGRATION_ERROR (детектор його не відкриє — без system_error власник не дізнався б про нього);
 *  - «покриває» (integrationAlertCoverage) — подія належить збою, про який повідомляє зведення: її момент лежить у
 *    проміжку INTEGRATION_ERROR цієї інтеграції (від INTEGRATION_WINDOW_HOURS до відкриття — до закриття; відкрита — без
 *    кінця). Закриття (людиною чи автоматичне) не змінює рішення для подій, що сталися ДО нього: перекриття вікна курсора
 *    перечитує ті самі події, і вони не стають system_error про вже повідомлений збій. АБО INTEGRATION_ERROR ще немає,
 *    але збоїв у вікні, яке побачать проходи детектора найближчих COVERAGE_LOOKAHEAD_MS, ≥ INTEGRATION_FAILURE_THRESHOLD
 *    (детектор відкриє проблему щонайпізніше наступним проходом) і людина не закривала таку проблему протягом вікна
 *    (інакше детектор її не відкриє — правило «приховано — не відкривати без погіршення»: тоді system_error, як раніше);
 *  - інтеграція події system_error: тип завдання (integrationOfJobType), CARRIER_UNAVAILABLE — перевізник.
 * Збій, що виріс із поодиноких (system_error про кожен збій нижче порогу), на порозі стає INTEGRATION_ERROR — одне
 * повідомлення «нова», подальші збої тієї ж інтеграції — у ньому (без system_error). Про накладну конкретного замовлення,
 * яку перевізник не створив, працівник і власник однаково отримують waybill_error (джерело shipments).
 */
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { issues, orders } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { logger } from "~/lib/logger.server";
import {
  DELIVERY_MONITOR_CODES,
  INTEGRATION_FAILURE_THRESHOLD,
  INTEGRATION_MONITOR_CODES,
  INTEGRATION_WINDOW_HOURS,
  PICKING_ALERT_CODES,
  integrationOfFingerprint,
  integrationOfJobType,
  isIssuePriority,
  type MonitoredIntegration,
} from "~/modules/monitoring/codes";
import { loadIntegrationHealth } from "~/modules/monitoring/detector.server";
import { MONITORING_DETECT_INTERVAL_MS } from "~/modules/monitoring/jobs";
import { monitorValueOf } from "~/modules/problems/present";
import { addIssueEvents } from "~/modules/problems/history.server";
import { effectivePrioritySql } from "~/modules/problems/problems.server";
import { getSetting } from "~/modules/settings/settings.server";
import type { IssueCode } from "~/modules/validation/types";
import { parsePayload, type ProblemAlertPayload } from "./payloads";
import type { NotificationEvent, ScanResult, ScanWindow } from "./sources.server";

/** Найменший пріоритет звичайного зведення (0 — «Низький» — лише в центрі проблем); IMMEDIATE_ALERT_CODES — за будь-якого. */
export const PROBLEM_ALERT_MIN_PRIORITY = 1;
/** Межа добору мілісекунди межі за замовчуванням (= SOURCE_BOUNDARY_LIMIT; без імпорту значення — sources.server імпортує цей модуль). */
const BOUNDARY_LIMIT = 10_000;
/** Повідомлення «знову працює» — лише про збій, закритий не раніше ніж стільки годин тому. */
export const RECOVERY_WINDOW_HOURS = 24;
/** Наперед: проходи детектора найближчих 20 хв (інтервал 10 хв, один пропущений прохід — запас). */
export const COVERAGE_LOOKAHEAD_MS = 2 * MONITORING_DETECT_INTERVAL_MS;

const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

/** Факти відстеження й повернень, які відкриває НЕ детектор (сервіс відстеження / повернень) — незалежно від контролю. */
export const TRACKING_ALERT_CODES = [
  "DELIVERY_PROBLEM",
  "CARRIER_SHIPMENT_DELETED",
  "DELIVERY_UNCONFIRMED",
  "PARCEL_RETURNED",
] as const satisfies readonly IssueCode[];
/**
 * Склад: замовлення скасовано, коли посилку вже пакували або запакували (packing/lifecycle.server.ts,
 * ORDER_CANCELLED_AFTER_PACKING) — посилку не можна віддавати перевізнику, товар — назад на полицю. Власнику — одразу
 * (аудит Telegram перед запуском: раніше лише в центрі проблем, і запакована посилка могла поїхати).
 */
export const PACKING_ALERT_CODES = ["ORDER_CANCELLED_AFTER_PACKING"] as const satisfies readonly IssueCode[];
/** Одразу, без мінімального пріоритету: факти доставки від перевізника, збої інтеграцій, скасування після пакування. */
export const IMMEDIATE_ALERT_CODES: readonly string[] = unique<string>([
  ...TRACKING_ALERT_CODES,
  "DELIVERY_REFUSED",
  "PARCEL_RETURNING",
  "PARCEL_LOST",
  ...INTEGRATION_MONITOR_CODES,
  ...PACKING_ALERT_CODES,
]);
/** Коди зведення з увімкненим контролем (детектор, відстеження, інтеграції, комплектація, пакування). */
export const PROBLEM_ALERT_CODES: readonly string[] = unique<string>([
  ...DELIVERY_MONITOR_CODES,
  ...INTEGRATION_MONITOR_CODES,
  ...TRACKING_ALERT_CODES,
  ...PICKING_ALERT_CODES,
  ...PACKING_ALERT_CODES,
]);
/** Коди зведення з вимкненим контролем (без детектора): факти відстеження, комплектація, скасування після пакування. */
export const ALWAYS_ALERT_CODES: readonly string[] = unique<string>([...TRACKING_ALERT_CODES, ...PICKING_ALERT_CODES, ...PACKING_ALERT_CODES]);

type Row = Record<string, unknown>;
const rowsOf = (r: unknown): Row[] => (Array.isArray(r) ? (r as Row[]) : ((r as { rows?: Row[] }).rows ?? []));
const ts = (d: Date): SQL => sql`${d.toISOString()}::timestamptz`;
const list = (values: readonly string[]): SQL => sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;
const HOUR_MS = 60 * 60 * 1000;

function countryOf(value: unknown): string | null {
  const v = typeof value === "string" ? value.trim().toUpperCase() : "";
  return /^[A-Z]{2}$/.test(v) ? v : null;
}

interface DueRow {
  id: string;
  code: string;
  fingerprint: string;
  orderId: string | null;
  orderNumber: string | null;
  country: string | null;
  priority: number;
  level: number;
  params: Record<string, string | number>;
  change: ProblemAlertPayload["change"];
  keyMs: number;
  /** Останнє сповіщення (момент події «знову працює»). */
  notifiedMs: number | null;
}

interface DueRange {
  from: Date | null;
  before: Date | null;
  limit: number;
}

/**
 * Проблеми, що чекають сповіщення, за зростанням моменту «настання» (ключ): відкриті проблеми кодів `codes` і — якщо
 * серед кодів є INTEGRATION_ERROR — автоматично закриті збої інтеграцій, про які власника сповіщали, але ще не
 * повідомили про відновлення.
 */
async function readDue(db: DbOrTx, codes: readonly string[], renotifyHours: number, now: Date, r: DueRange): Promise<DueRow[]> {
  const interval = sql`make_interval(hours => ${renotifyHours}::int)`;
  const recovery = codes.includes("INTEGRATION_ERROR")
    ? sql`(${issues.code} = 'INTEGRATION_ERROR' and ${issues.status} = 'resolved' and ${issues.resolution} = 'auto_resolved'
        and ${issues.resolvedBy} = ${SYSTEM_ACTOR.id} and ${issues.notifiedAt} is not null and coalesce(${issues.notifiedLevel}, 1) > 0
        and ${issues.resolvedAt} >= ${ts(new Date(now.getTime() - RECOVERY_WINDOW_HOURS * HOUR_MS))})`
    : sql`false`;
  const change = sql`(case
    when ${issues.status} = 'resolved' then 'resolved'
    when ${issues.notifiedLevel} is not null and ${issues.level} > ${issues.notifiedLevel} then 'worse'
    when ${issues.notifiedAt} is null then 'new'
    when ${issues.notifiedAt} <= ${ts(now)} - ${interval} then 'repeat'
  end)`;
  const key = sql`(case
    when ${issues.status} = 'resolved' then coalesce(${issues.resolvedAt}, ${issues.updatedAt})
    when ${issues.notifiedAt} is null or (${issues.notifiedLevel} is not null and ${issues.level} > ${issues.notifiedLevel}) then ${issues.updatedAt}
    else ${issues.notifiedAt} + ${interval} end)`;
  const rows = rowsOf(
    await db.execute(sql`
      select * from (
        select ${issues.id} as id, ${issues.code} as code, ${issues.fingerprint} as fingerprint, ${issues.orderId} as order_id,
          o.order_number, o.ship_country_code as country, ${effectivePrioritySql} as priority, ${issues.level}::int as level,
          ${issues.params} as params, ${change} as change,
          round(extract(epoch from date_trunc('milliseconds', ${key})) * 1000)::float8 as key_ms,
          (extract(epoch from ${issues.notifiedAt}) * 1000)::float8 as notified_ms
        from ${issues} left join ${orders} o on o.id = ${issues.orderId}
        where (${issues.status} = 'open' and ${issues.code} in ${list(codes)}) or ${recovery}
      ) d
      where d.change is not null and (d.priority >= ${PROBLEM_ALERT_MIN_PRIORITY} or d.code in ${list(IMMEDIATE_ALERT_CODES)})
        ${r.from ? sql`and d.key_ms >= ${r.from.getTime()}` : sql``}
        ${r.before ? sql`and d.key_ms < ${r.before.getTime()}` : sql``}
      order by d.key_ms, d.id
      limit ${r.limit}`),
  );
  return rows.map((x) => ({
    id: String(x.id),
    code: String(x.code),
    fingerprint: String(x.fingerprint),
    orderId: x.order_id ? String(x.order_id) : null,
    orderNumber: typeof x.order_number === "string" ? x.order_number : null,
    country: countryOf(x.country),
    priority: Number(x.priority),
    level: Number(x.level),
    params: (x.params ?? {}) as Record<string, string | number>,
    change: x.change as ProblemAlertPayload["change"],
    keyMs: Number(x.key_ms),
    notifiedMs: x.notified_ms === null || x.notified_ms === undefined ? null : Number(x.notified_ms),
  }));
}

function toPayload(r: DueRow): ProblemAlertPayload | null {
  // «Знову працює» — без значень відкритого збою (вони застаріли на момент закриття).
  const { value, threshold } = r.change === "resolved" ? { value: null, threshold: null } : monitorValueOf({ code: r.code, params: r.params });
  const priority = Math.max(0, Math.min(3, Math.trunc(r.priority)));
  const payload = {
    issueId: r.id,
    code: r.code,
    orderId: r.orderId,
    orderNumber: r.orderNumber,
    country: r.country,
    priority: isIssuePriority(priority) ? priority : 1,
    level: Math.max(0, Math.min(9, Math.trunc(r.level))),
    change: r.change,
    value: value === null ? null : Math.max(0, Math.trunc(value)),
    threshold: threshold === null ? null : Math.max(0, Math.trunc(threshold)),
    integration: r.code === "INTEGRATION_ERROR" ? integrationOfFingerprint(r.fingerprint) : null,
  };
  // Номер, якого не приймає схема (керівні символи), — без номера (кнопка картки однаково веде за id).
  return parsePayload("problem_alert", payload) ?? (payload.orderNumber ? parsePayload("problem_alert", { ...payload, orderNumber: null }) : null);
}

const CHANGE_TAGS: Readonly<Record<ProblemAlertPayload["change"], string>> = { new: "n", worse: "w", repeat: "r", resolved: "s" };

/** Ключ дедуплікації: проблема + рівень + вид + момент настання (секунди). */
export function problemAlertDedupeKey(issueId: string, level: number, change: ProblemAlertPayload["change"], keyMs: number): string {
  return `monitor:${issueId}:${level}:${CHANGE_TAGS[change]}:${Math.floor(keyMs / 1000)}`;
}

export async function scanMonitoring(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const settings = await getSetting(db, "monitoring");
  const codes = settings.enabled ? PROBLEM_ALERT_CODES : ALWAYS_ALERT_CODES;
  const page = await readDue(db, codes, settings.renotifyHours, w.now, { from: null, before: null, limit: w.limit });
  let rows = page;
  let truncatedAt: Date | null = null;
  if (page.length > 0 && page.length >= w.limit) {
    // Повна сторінка: добір усіх рядків мілісекунди її останнього ключа (як readKeyed інших джерел); решта — наступним
    // проходом (позначені «сповіщено» вже не чекають).
    const boundaryMs = page[page.length - 1]!.keyMs;
    const cap = Math.max(1, w.boundaryLimit ?? BOUNDARY_LIMIT);
    const tied = await readDue(db, codes, settings.renotifyHours, w.now, { from: new Date(boundaryMs), before: new Date(boundaryMs + 1), limit: cap + 1 });
    if (tied.length > cap) {
      logger.warn("messenger.notify_boundary_capped", { query: "monitoring.issues", pageRows: page.length, kept: cap, cap });
      tied.length = cap;
    }
    rows = [...page.filter((r) => r.keyMs < boundaryMs), ...tied];
    truncatedAt = new Date(boundaryMs + 1);
  }
  const events: NotificationEvent[] = [];
  for (const r of rows) {
    const payload = toPayload(r);
    if (!payload) {
      logger.warn("messenger.notify_invalid_event", { kind: "problem_alert" });
      continue;
    }
    // «Знову працює» — подія моменту останнього сповіщення про збій (прив'язка, створена пізніше, про збій не чула).
    const at = r.change === "resolved" && r.notifiedMs !== null && Number.isFinite(r.notifiedMs) ? new Date(r.notifiedMs) : w.now;
    events.push({ kind: "problem_alert", dedupeKey: problemAlertDedupeKey(r.id, payload.level, r.change, r.keyMs), payload, at });
  }
  return { events, truncatedAt };
}

/**
 * Після постановки зведення в чергу: відкриті проблеми — notified_at = зараз, notified_level = рівень сповіщення; збій,
 * про відновлення якого повідомлено, — notified_at = зараз, notified_level = 0 (більше не чекає). Подія історії
 * «notified» (система; рівень і вид). updated_at не змінюється (він — ключ «нових» і «погіршених»).
 */
export async function markMonitoringNotified(db: DbOrTx, events: readonly NotificationEvent[], now: Date): Promise<number> {
  const due = new Map<string, ProblemAlertPayload>();
  for (const e of events) {
    if (e.kind !== "problem_alert") continue;
    const p = parsePayload("problem_alert", e.payload);
    if (p) due.set(p.issueId, p);
  }
  const items = [...due.values()];
  if (items.length === 0) return 0;
  const open = items.filter((p) => p.change !== "resolved");
  const recovered = items.filter((p) => p.change === "resolved");
  // Лише проблеми, що ДОСІ чекають сповіщення (умова readDue): паралельний прохід (другий екземпляр під час розгортання)
  // міг щойно позначити їх сам — тоді без другої події історії «сповіщено» і без відкату notified_level до нижчого рівня
  // (інакше наступний прохід надіслав би «погіршилась» про рівень, про який власник уже отримав повідомлення).
  const { renotifyHours } = await getSetting(db, "monitoring");
  const interval = sql`make_interval(hours => ${renotifyHours}::int)`;
  let marked = 0;
  for (let i = 0; i < open.length; i += 500) {
    const chunk = open.slice(i, i + 500);
    const values = sql.join(
      chunk.map((p) => sql`(${p.issueId}::uuid, ${p.level}::smallint)`),
      sql`, `,
    );
    const rows = rowsOf(
      await db.execute(sql`
        update ${issues} as i set notified_at = ${ts(now)}, notified_level = v.level
        from (values ${values}) as v(id, level)
        where i.id = v.id and i.status = 'open'
          and (i.notified_at is null or i.notified_level is null or i.notified_level < v.level or i.notified_at <= ${ts(now)} - ${interval})
        returning i.id, i.order_id, v.level`),
    );
    marked += rows.length;
    await addIssueEvents(
      db,
      rows.map((r) => {
        const p = due.get(String(r.id))!;
        return {
          issueId: String(r.id),
          orderId: r.order_id ? String(r.order_id) : null,
          type: "notified" as const,
          actor: SYSTEM_ACTOR,
          params: { level: Number(r.level), change: p.change },
          at: now,
        };
      }),
    );
  }
  for (let i = 0; i < recovered.length; i += 500) {
    const chunk = recovered.slice(i, i + 500);
    const values = sql.join(
      chunk.map((p) => sql`(${p.issueId}::uuid)`),
      sql`, `,
    );
    // Один раз: лише закритий збій, про відновлення якого ще не повідомлено (паралельний прохід — без другої події).
    const rows = rowsOf(
      await db.execute(sql`
        update ${issues} as i set notified_at = ${ts(now)}, notified_level = 0
        from (values ${values}) as v(id)
        where i.id = v.id and i.status = 'resolved' and i.code = 'INTEGRATION_ERROR' and i.notified_at is not null
          and coalesce(i.notified_level, 1) > 0
        returning i.id, i.order_id, i.level`),
    );
    marked += rows.length;
    await addIssueEvents(
      db,
      rows.map((r) => ({
        issueId: String(r.id),
        orderId: r.order_id ? String(r.order_id) : null,
        type: "notified" as const,
        actor: SYSTEM_ACTOR,
        params: { level: Number(r.level), change: "resolved" },
        at: now,
      })),
    );
  }
  return marked;
}

// ---------------------------------------------------------------------------------------------------------------------
// Один маршрут на збій інтеграції: system_error ↔ INTEGRATION_ERROR (правило — в описі модуля)
// ---------------------------------------------------------------------------------------------------------------------

/** Інтеграція події system_error: завдання інтеграції (integrationOfJobType), CARRIER_UNAVAILABLE — перевізник; інше — null. */
export function systemEventIntegration(e: NotificationEvent): MonitoredIntegration | null {
  if (e.kind !== "system_error") return null;
  const p = parsePayload("system_error", e.payload);
  if (!p) return null;
  return p.source === "job" ? integrationOfJobType(p.jobType) : "carrier";
}

/** Чи повідомляє зведення проблем про збій інтеграції в момент події (правило — в описі модуля). */
export interface IntegrationAlertCoverage {
  covers(integration: MonitoredIntegration, atMs: number): boolean;
}

const NO_COVERAGE: IntegrationAlertCoverage = { covers: () => false };

/**
 * Проміжки збоїв інтеграцій, про які повідомляє зведення (INTEGRATION_ERROR: від вікна до відкриття до закриття), і збої,
 * які детектор відкриє найближчим проходом (loadIntegrationHealth детектора на момент now + COVERAGE_LOOKAHEAD_MS).
 * `since` — найраніша подія, яку треба оцінити (закриті до неї проблеми не читаються). Вимкнений контроль — нічого не
 * покрито. Налаштування й проблеми INTEGRATION_ERROR (2 запити) + агрегати збоїв детектора.
 */
export async function integrationAlertCoverage(db: DbOrTx, now: Date, since: Date): Promise<IntegrationAlertCoverage> {
  if (!(await getSetting(db, "monitoring")).enabled) return NO_COVERAGE;
  const windowMs = INTEGRATION_WINDOW_HOURS * HOUR_MS;
  const humanSinceMs = now.getTime() - windowMs;
  const closedAt = sql`coalesce(${issues.resolvedAt}, ${issues.updatedAt})`;
  const rows = await db
    .select({
      fingerprint: issues.fingerprint,
      status: issues.status,
      resolvedBy: issues.resolvedBy,
      createdMs: sql<number>`(extract(epoch from ${issues.createdAt}) * 1000)::float8`.mapWith(Number),
      closedMs: sql<number>`(extract(epoch from ${closedAt}) * 1000)::float8`.mapWith(Number),
    })
    .from(issues)
    .where(
      and(
        eq(issues.code, "INTEGRATION_ERROR"),
        or(eq(issues.status, "open"), sql`${closedAt} >= ${ts(new Date(Math.min(since.getTime(), humanSinceMs)))}`),
      ),
    );
  const spans = new Map<MonitoredIntegration, Array<{ fromMs: number; toMs: number | null }>>();
  const closedByHuman = new Set<MonitoredIntegration>();
  for (const r of rows) {
    const integration = integrationOfFingerprint(r.fingerprint);
    if (!integration) continue;
    const open = r.status === "open";
    const list = spans.get(integration) ?? [];
    list.push({ fromMs: r.createdMs - windowMs, toMs: open ? null : r.closedMs });
    spans.set(integration, list);
    if (!open && r.resolvedBy !== SYSTEM_ACTOR.id && r.closedMs >= humanSinceMs) closedByHuman.add(integration);
  }
  // Ще не відкрита, але відкриється найближчим проходом детектора: події вікна, яке він побачить.
  const horizon = new Date(now.getTime() + COVERAGE_LOOKAHEAD_MS);
  const predictedFromMs = horizon.getTime() - windowMs;
  const predicted = new Set<MonitoredIntegration>();
  for (const h of await loadIntegrationHealth(db, horizon)) {
    if (h.count >= INTEGRATION_FAILURE_THRESHOLD && !closedByHuman.has(h.integration)) predicted.add(h.integration);
  }
  return {
    covers: (integration, atMs) =>
      (spans.get(integration) ?? []).some((s) => atMs >= s.fromMs && (s.toMs === null || atMs <= s.toMs)) ||
      (predicted.has(integration) && atMs >= predictedFromMs),
  };
}

/** Проблема PARCEL_RETURNED «належить» події переходу в «Повернено», якщо відкрита в межах цього часу від неї. */
export const PARCEL_RETURNED_COVER_MS = 60 * 60 * 1000;

/**
 * Повернення посилки за відстеженням (parcel_returned, source "tracking") → групи одержувачів за правилом «один
 * маршрут»: модуль відстеження в тій самій транзакції, що й перехід замовлення в «Повернено», відкриває проблему
 * PARCEL_RETURNED, а її власник зі зведенням проблем отримує як problem_alert (одразу й з повтором, поки товар не
 * прийнято). Тож таку подію parcel_returned отримують лише одержувачі БЕЗ зведення (працівники; власник, що вимкнув
 * зведення). Решта подій (ручний перехід у «Повернено» без проблеми, випадки повернення з розділу «Повернення») — усім,
 * як раніше. Рішення — за НАЯВНІСТЮ проблеми (відкритої чи вже закритої), а не за її станом: перекриття вікна курсора
 * перечитує ті самі події, і закрита тим часом проблема не перетворює подію на друге повідомлення власнику.
 * Запит — лише коли є і подія відстеження, і одержувач зведення.
 */
export async function routeReturnEvents<R extends { linkId: string }>(
  db: DbOrTx,
  events: readonly NotificationEvent[],
  returnRecipients: readonly R[],
  alertRecipients: readonly R[],
): Promise<Array<{ events: NotificationEvent[]; recipients: R[] }>> {
  const alerted = new Set(alertRecipients.map((r) => r.linkId));
  const orderOf = (e: NotificationEvent): string | null =>
    e.kind === "parcel_returned" && e.payload.source === "tracking" && typeof e.payload.orderId === "string" ? e.payload.orderId : null;
  const orderIds = [...new Set(events.map(orderOf).filter((id): id is string => id !== null))];
  if (alerted.size === 0 || orderIds.length === 0) return [{ events: [...events], recipients: [...returnRecipients] }];
  const rows = await db
    .select({ orderId: issues.orderId, createdAt: issues.createdAt })
    .from(issues)
    .where(and(eq(issues.code, "PARCEL_RETURNED"), inArray(issues.orderId, orderIds)));
  const covered = (e: NotificationEvent) => {
    const orderId = orderOf(e);
    return (
      orderId !== null &&
      rows.some((r) => r.orderId === orderId && Math.abs(r.createdAt.getTime() - e.at.getTime()) <= PARCEL_RETURNED_COVER_MS)
    );
  };
  return [
    { events: events.filter((e) => !covered(e)), recipients: [...returnRecipients] },
    { events: events.filter(covered), recipients: returnRecipients.filter((r) => !alerted.has(r.linkId)) },
  ];
}

/**
 * Події system_error → групи одержувачів за правилом «один маршрут»: подія, яку покриває зведення проблем (у момент
 * події — integrationAlertCoverage), — лише одержувачам без зведення (problem_alert вимкнено); решта — усім одержувачам
 * system_error. Запити — лише коли є і подія інтеграції, і одержувач зведення.
 */
export async function routeSystemEvents<R extends { linkId: string }>(
  db: DbOrTx,
  events: readonly NotificationEvent[],
  systemRecipients: readonly R[],
  alertRecipients: readonly R[],
  now: Date,
): Promise<Array<{ events: NotificationEvent[]; recipients: R[] }>> {
  const integrations = events.map(systemEventIntegration);
  const alerted = new Set(alertRecipients.map((r) => r.linkId));
  if (alerted.size === 0 || integrations.every((i) => i === null)) return [{ events: [...events], recipients: [...systemRecipients] }];
  const since = Math.min(...events.filter((_, i) => integrations[i] !== null).map((e) => e.at.getTime()));
  const coverage = await integrationAlertCoverage(db, now, new Date(since));
  const routed: NotificationEvent[] = [];
  const plain: NotificationEvent[] = [];
  events.forEach((e, i) => {
    const integration = integrations[i];
    if (integration && coverage.covers(integration, e.at.getTime())) routed.push(e);
    else plain.push(e);
  });
  return [
    { events: plain, recipients: [...systemRecipients] },
    { events: routed, recipients: systemRecipients.filter((r) => !alerted.has(r.linkId)) },
  ];
}
