/**
 * Джерело «monitoring»: сповіщення власнику про проблеми центру «Проблеми» (problem_alert, одне зведення на прохід —
 * відправник групує всі рядки проходу в одне повідомлення). Без персональних даних: номер замовлення, країна, код,
 * пріоритет, рівень, значення й поріг (год / дн.).
 *
 * Джерело описує СТАН, а не журнал подій: кожен прохід бере відкриті проблеми, про які власника ще не сповіщено або
 * сповіщено з меншим рівнем, чи повтор яких настав:
 *  - new    — сповіщення ще не було (notified_at порожній): нова або знову відкрита проблема;
 *  - worse  — рівень вищий, ніж у останньому сповіщенні (notified_level);
 *  - repeat — проблема відкрита без погіршення довше за monitoring.renotifyHours від останнього сповіщення.
 * Після постановки в чергу (notify.server.ts → markMonitoringNotified) — notified_at / notified_level і подія історії
 * «notified»; до позначки (збій між чергою й позначкою) повторний прохід дає ТІ САМІ ключі дедуплікації
 * (`monitor:<проблема>:<рівень>:<n|w|r>:<момент>`) — рядок черги не дублюється. Позначка — лише поки проблема ще чекає
 * сповіщення (паралельний прохід другого екземпляра не пише другу подію й не відкочує рівень).
 * Курсор джерела вибірку не обмежує (стан, а не журнал); сторінка й добір мілісекунди межі — як у решти джерел, тож
 * курсор завжди просувається. Подія — «зараз»: щойно прив'язаний власник отримує одне зведення ще не надісланих
 * відкритих проблем (поточний стан, не історію подій), далі — лише нові, погіршені й повтори.
 *
 * Коди: контроль доставки (DELIVERY_MONITOR_CODES; вимкнений контроль — monitoring.enabled = false — без них) і
 * повідомлення комплектації (PICKING_ALERT_CODES, пріоритет щонайменше «Високий»). INTEGRATION_ERROR сюди НЕ входить:
 * збої інтеграцій власник отримує сповіщенням system_error (завдання, що вичерпали спроби; «перевізник недоступний») —
 * одне сповіщення на збій, без дубля зведенням проблем; INTEGRATION_ERROR видно в центрі проблем, у боті й у щоденному
 * звіті (docs/telegram-readiness.md).
 */
import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { issues, orders } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { logger } from "~/lib/logger.server";
import { DELIVERY_MONITOR_CODES, PICKING_ALERT_CODES, integrationOfFingerprint, isIssuePriority } from "~/modules/monitoring/codes";
import { monitorValueOf } from "~/modules/problems/present";
import { addIssueEvents } from "~/modules/problems/history.server";
import { PICKING_MIN_PRIORITY } from "~/modules/problems/priority";
import { getSetting } from "~/modules/settings/settings.server";
import { parsePayload, type ProblemAlertPayload } from "./payloads";
import type { NotificationEvent, ScanResult, ScanWindow } from "./sources.server";

/** Найменший пріоритет, про який сповіщається власник (0 — «Низький» — лише в центрі проблем). */
export const PROBLEM_ALERT_MIN_PRIORITY = 1;
/** Межа добору мілісекунди межі за замовчуванням (= SOURCE_BOUNDARY_LIMIT; без імпорту значення — sources.server імпортує цей модуль). */
const BOUNDARY_LIMIT = 10_000;
/** Коди зведення (без INTEGRATION_ERROR — див. опис модуля). */
export const PROBLEM_ALERT_CODES: readonly string[] = [...DELIVERY_MONITOR_CODES, ...PICKING_ALERT_CODES];

type Row = Record<string, unknown>;
const rowsOf = (r: unknown): Row[] => (Array.isArray(r) ? (r as Row[]) : ((r as { rows?: Row[] }).rows ?? []));
const ts = (d: Date): SQL => sql`${d.toISOString()}::timestamptz`;
const list = (values: readonly string[]): SQL => sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;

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
}

interface DueRange {
  from: Date | null;
  before: Date | null;
  limit: number;
}

/** Відкриті проблеми, що чекають сповіщення, за зростанням моменту «настання» (ключ). */
async function readDue(db: DbOrTx, codes: readonly string[], renotifyHours: number, now: Date, r: DueRange): Promise<DueRow[]> {
  const interval = sql`make_interval(hours => ${renotifyHours}::int)`;
  const change = sql`(case
    when i.notified_level is not null and i.level > i.notified_level then 'worse'
    when i.notified_at is null then 'new'
    when i.notified_at <= ${ts(now)} - ${interval} then 'repeat'
  end)`;
  const key = sql`(case when i.notified_at is null or (i.notified_level is not null and i.level > i.notified_level)
    then i.updated_at else i.notified_at + ${interval} end)`;
  const priority = sql`(case when i.code in ${list(PICKING_ALERT_CODES)} then greatest(i.priority, ${PICKING_MIN_PRIORITY}::smallint) else i.priority end)`;
  const rows = rowsOf(
    await db.execute(sql`
      select * from (
        select i.id, i.code, i.fingerprint, i.order_id, o.order_number, o.ship_country_code as country, ${priority}::int as priority,
          i.level::int as level, i.params, ${change} as change,
          round(extract(epoch from date_trunc('milliseconds', ${key})) * 1000)::float8 as key_ms
        from ${issues} i left join ${orders} o on o.id = i.order_id
        where i.status = 'open' and i.code in ${list(codes)}
      ) d
      where d.change is not null and d.priority >= ${PROBLEM_ALERT_MIN_PRIORITY}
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
  }));
}

function toPayload(r: DueRow): ProblemAlertPayload | null {
  const { value, threshold } = monitorValueOf({ code: r.code, params: r.params });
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

/** Ключ дедуплікації: проблема + рівень + вид + момент настання (секунди). */
export function problemAlertDedupeKey(issueId: string, level: number, change: ProblemAlertPayload["change"], keyMs: number): string {
  const tag = change === "new" ? "n" : change === "worse" ? "w" : "r";
  return `monitor:${issueId}:${level}:${tag}:${Math.floor(keyMs / 1000)}`;
}

export async function scanMonitoring(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const settings = await getSetting(db, "monitoring");
  const codes = settings.enabled ? PROBLEM_ALERT_CODES : [...PICKING_ALERT_CODES];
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
    events.push({ kind: "problem_alert", dedupeKey: problemAlertDedupeKey(r.id, payload.level, r.change, r.keyMs), payload, at: w.now });
  }
  return { events, truncatedAt };
}

/**
 * Після постановки зведення в чергу: notified_at = зараз, notified_level = рівень сповіщення (лише відкриті проблеми) і
 * подія історії «notified» (система; рівень і вид). updated_at не змінюється (він — ключ «нових» і «погіршених»).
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
  // Лише проблеми, що ДОСІ чекають сповіщення (умова readDue): паралельний прохід (другий екземпляр під час розгортання)
  // міг щойно позначити їх сам — тоді без другої події історії «сповіщено» і без відкату notified_level до нижчого рівня
  // (інакше наступний прохід надіслав би «погіршилась» про рівень, про який власник уже отримав повідомлення).
  const { renotifyHours } = await getSetting(db, "monitoring");
  const interval = sql`make_interval(hours => ${renotifyHours}::int)`;
  let marked = 0;
  for (let i = 0; i < items.length; i += 500) {
    const chunk = items.slice(i, i + 500);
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
  return marked;
}
