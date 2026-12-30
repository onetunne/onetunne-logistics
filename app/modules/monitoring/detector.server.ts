/**
 * Детектор проблем контролю доставки й інтеграцій (центр «Проблеми»). Один прохід — одна транзакція під
 * pg_try_advisory_xact_lock (паралельний прохід — пропуск, не очікування); читання — кілька запитів на множинах
 * (без N+1), кожен обмежений MONITOR_CANDIDATE_LIMIT рядків (понад — попередження в журналі з кількостями, і проблеми
 * цього коду в такому проході автоматично не закриваються).
 *
 * Умови (пороги — налаштування monitoring, країна доставки × перевізник: thresholds.ts; рівні й пріоритети — conditions.ts):
 *  - MONITOR_NO_WAYBILL — оплачене замовлення до передачі перевізнику (paid / awaiting_review / needs_correction і
 *    черга пакування без накладної) без активної накладної довше порогу. Відлік — від появи оплаченого замовлення в
 *    застосунку: greatest(placed_at, created_at) (окремої дати оплати немає; замовлення потрапляє в застосунок оплаченим).
 *    Не враховуються: скасовані (статус), повністю повернені кошти (refunded / voided), виконані в Shopify (проблема
 *    SHOPIFY_FULFILLED_OUTSIDE_APP). Тестові замовлення Shopify — як звичайні (облік операцій їх не виключає, лише фінанси).
 *    Перевізник для порогу — типовий перевізник (накладної ще немає).
 *  - MONITOR_NOT_HANDED_OVER — активна накладна (created) без фактичної передачі довше порогу від створення накладної.
 *  - Далі — лише відправлення перевізників, що вміють відстеження (capabilities.tracking), замовлення в дорозі
 *    (handed_to_carrier / in_transit / customs / delivery_problem), ще не доставлені:
 *    PARCEL_LOST — статус відстеження `lost` (втрату підтвердив перевізник); DELIVERY_REFUSED / PARCEL_RETURNING —
 *    зі збережених ознак повернення (modules/tracking: shipments.return_reason / return_detected_at, статус
 *    `returning`): відмова одержувача (return_reason refused) → DELIVERY_REFUSED, інші ознаки повернення → PARCEL_RETURNING;
 *    поточний код перевізника змінюється, поки посилка їде назад, тож він — лише запасний шлях для відправлень без
 *    збережених ознак (CARRIER_REFUSAL_CODES / CARRIER_RETURN_CODES, codes.ts). Початок умови — return_detected_at.
 *    Посилка повернулась (статус `returned`, замовлення «Повернено») — умова зникає й проблема закривається
 *    автоматично (далі — PARCEL_RETURNED сервісу відстеження). Зміна маршруту (переадресація, утилізація) — не
 *    повернення: для неї діють звичайні умови нижче. Інакше:
 *    MONITOR_CUSTOMS_STUCK — статус `customs` довше порогу (від першої митної події відстеження після останньої
 *    немитної; немає подій — від carrier_status_at, далі — від передачі);
 *    MONITOR_TRACKING_STALE — статус (крім митниці) не змінювався довше порогу: від carrier_status_at («час останньої
 *    зміни статусу у перевізника»), немає — від передачі;
 *    MONITOR_DELIVERY_OVERDUE — від фактичної передачі минуло більше за очікуваний термін deliveryDays (дати доставки
 *    від перевізника застосунок не зберігає; поріг не задано — перевірки немає).
 *    Умови відстеження оцінюються лише поки автоматичне відстеження увімкнене (tracking.enabled). Збій опитування
 *    перевізника (tracking/poll-health.server.ts: невдалі опитування після останнього вдалого) — умови тривалості його
 *    накладних (немає передачі, митниця, без змін, термін доставки) оцінюються станом на початок збою: відсутність нових
 *    даних через збій API — це INTEGRATION_ERROR (carrier), а не «посилка без змін статусу».
 *  - INTEGRATION_ERROR (shopify / carrier / telegram) — збої за останні INTEGRATION_WINDOW_HOURS год: невдалі спроби
 *    фонових завдань інтеграції (dead — усі спроби; queued з last_error — спроби, що вже не вдалися; failed із префіксом
 *    JOB_SUPERSEDED_ERROR_PREFIX — збій періодичного завдання, наступний запуск якого вже в черзі; integrationOfJobType),
 *    для перевізника також CARRIER_UNAVAILABLE, накладні з невідомим результатом (unknown) і невдалі опитування
 *    відстеження (tracking.poll_failed), для Telegram — рядки черги сповіщень, що не надіслано через помилку каналу.
 *    Відкривається від INTEGRATION_FAILURE_THRESHOLD збоїв, лишається відкритою, поки у вікні є хоч один збій,
 *    закривається автоматично, коли збоїв у вікні немає.
 *
 * Запис: одна відкрита проблема на умову (fingerprint monitor:<код>:<замовлення> / monitor:INTEGRATION_ERROR:<інтеграція>);
 * історія (issue_events): opened (значення, поріг, одиниця, рівень), worsened / improved (зміна рівня), auto_resolved
 * (умова зникла: status resolved, resolved_by "system"), reopened. Проблеми відстеження накладної перевізника, що зараз
 * не вміє відстеження (не в trackingCarrierCodes), автоматично не закриваються — їхню умову прохід не перевіряв.
 * Приховану (dismissed) або вирішену людиною проблему НЕ відкрито знову для ТІЄЇ САМОЇ умови (людина закрила її після
 * початку умови), поки умова не погіршиться (рівень вищий, ніж під час закриття) — тоді той самий рядок відкривається
 * знову (reopened). Умова, що почалася після закриття (нова накладна, нова зміна статусу), — нова проблема.
 * issues.updated_at змінюється лише при зміні стану (створено, рівень, відкрито знову, закрито) — це основа ключів
 * сповіщень власнику (source-monitoring.server.ts); щопрохідне оновлення значення — лише params і last_seen_at.
 */
import { and, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { auditLog, issues, jobs, messengerOutbox, orders, shipments } from "~/db/schema";
import type { OrderStatus } from "~/domain/order-status";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { logger } from "~/lib/logger.server";
import { JOB_SUPERSEDED_ERROR_PREFIX } from "~/modules/jobs/queue.server";
import { addIssueEvents, type IssueEventInput } from "~/modules/problems/history.server";
import { VALIDATABLE_STATUSES } from "~/modules/orders/workflow.server";
import { PACKING_QUEUE_STATUSES } from "~/modules/packing/constants";
import { getSetting } from "~/modules/settings/settings.server";
import type { MonitoringSettings } from "~/modules/settings/schema";
import { TRACKING_POLL_ENTITY, TRACKING_POLL_FAILED, trackingOutageStarts } from "~/modules/tracking/poll-health.server";
import { isTrackingReturnReason } from "~/integrations/carriers/types";
import type { ServiceContext } from "~/server/types";
import {
  CARRIER_REFUSAL_CODES,
  CARRIER_RETURN_CODES,
  INTEGRATION_FAILURE_THRESHOLD,
  INTEGRATION_WINDOW_HOURS,
  MONITORED_INTEGRATIONS,
  MONITORING_ISSUE_CODES,
  integrationFingerprint,
  integrationOfJobType,
  monitorFingerprint,
  type DeliveryMonitorCode,
  type MonitoredIntegration,
  type MonitoringCode,
  type MonitorUnit,
} from "./codes";
import { levelFor, priorityFor, severityFor, wholeUnits } from "./conditions";
export { INTEGRATION_FAILURE_THRESHOLD, INTEGRATION_WINDOW_HOURS };
import { DAY_MS, effectiveThresholds, HOUR_MS, minThresholdMs, type EffectiveThresholds } from "./thresholds";

/** Найбільше рядків-кандидатів одного запиту за прохід (понад — попередження; автоматичне закриття коду пропускається). */
export const MONITOR_CANDIDATE_LIMIT = 2000;
/** Ключ рекомендаційного блокування проходу (hashtext — стабільний int4). */
const DETECT_LOCK_KEY = "ot:monitoring-detect";

/** Статуси замовлення до фактичної передачі перевізнику (накладна ще потрібна або очікує передачі). */
export const PRE_HANDOVER_ORDER_STATUSES: readonly OrderStatus[] = [...VALIDATABLE_STATUSES, ...PACKING_QUEUE_STATUSES];
/** Статуси «в дорозі» (передано перевізнику, ще не доставлено й не повернено). */
export const IN_TRANSIT_ORDER_STATUSES: readonly OrderStatus[] = ["handed_to_carrier", "in_transit", "customs", "delivery_problem"];
const ACTIVE_SHIPMENT = ["creating", "created", "unknown"] as const;
/** Помилки черги сповіщень, що НЕ є збоєм каналу (дані / шаблон застосунку). */
const OUTBOX_INTERNAL_ERRORS = ["invalid_payload", "render_failed"] as const;

export interface DetectOptions {
  /** Налаштування (типово — збережені monitoring). */
  settings?: MonitoringSettings;
  /** Коди перевізників з відстеженням (типово — зареєстровані адаптери з capabilities.tracking). */
  trackingCarrierCodes?: readonly string[];
  /** Межа кандидатів одного запиту (тести). */
  candidateLimit?: number;
}

export interface DetectSummary {
  /** disabled — вимкнено власником; locked — інший прохід ще триває. */
  skipped: "disabled" | "locked" | null;
  opened: number;
  reopened: number;
  worsened: number;
  improved: number;
  resolved: number;
  /** Відкриті проблеми, умова яких підтверджена без зміни рівня. */
  unchanged: number;
  /** Пригнічено: людина приховала / вирішила ту саму умову (без погіршення). */
  suppressed: number;
  /** Коди, запит яких досяг межі (автоматичне закриття для них пропущено). */
  capped: MonitoringCode[];
}

/** Умова, що виконується зараз (кандидат на відкриту проблему). */
export interface MonitorCandidate {
  code: MonitoringCode;
  fingerprint: string;
  orderId: string | null;
  shipmentId: string | null;
  /** Початок умови (епізод): закриття людиною після нього пригнічує ту саму умову. */
  sinceMs: number;
  level: number;
  value: number | null;
  threshold: number | null;
  unit: MonitorUnit | "count" | null;
  params: Record<string, string | number>;
}

type Row = Record<string, unknown>;
const rowsOf = (r: unknown): Row[] => (Array.isArray(r) ? (r as Row[]) : ((r as { rows?: Row[] }).rows ?? []));
const ts = (d: Date): SQL => sql`${d.toISOString()}::timestamptz`;
const epochMs = (expr: SQL): SQL<number> => sql<number>`(extract(epoch from (${expr})) * 1000)::float8`.mapWith(Number);
const epochMsOrNull = (expr: SQL): SQL<number | null> => sql<number | null>`(extract(epoch from (${expr})) * 1000)::float8`.mapWith((v) => (v === null ? null : Number(v)));
const list = (values: readonly string[]): SQL => sql`(${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;

function countryOf(value: string | null | undefined): string | null {
  const v = (value ?? "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(v) ? v : null;
}

/** Коди перевізників з відстеженням (зареєстровані адаптери). */
export function trackingCarrierCodesOf(ctx: Pick<ServiceContext, "carriers">): string[] {
  return ctx.carriers
    .list()
    .filter((a) => a.capabilities.tracking && typeof a.getTracking === "function")
    .map((a) => a.code);
}

/**
 * «Зараз» для умов тривалості накладної перевізника: під час збою опитування (trackingOutageStarts) — початок збою.
 * Посилка, що вже порушила поріг до збою, лишається проблемою (без погіршення); нові умови через відсутність даних не
 * відкриваються; після відновлення — звичайна оцінка за свіжими даними.
 */
function dataNowMs(outage: ReadonlyMap<string, number>, carrier: string, nowMs: number): number {
  const since = outage.get(carrier);
  return since === undefined ? nowMs : Math.min(nowMs, since);
}

// ---------------------------------------------------------------------------------------------------------------------
// Кандидати
// ---------------------------------------------------------------------------------------------------------------------

interface Collected {
  candidates: MonitorCandidate[];
  /** Коди, для яких відкриті проблеми без кандидата закриваються (запит виконано й не обрізано). */
  evaluated: Set<MonitoringCode>;
  capped: MonitoringCode[];
}

function durationCandidate(
  code: DeliveryMonitorCode,
  orderId: string,
  shipmentId: string | null,
  sinceMs: number,
  nowMs: number,
  threshold: number,
  unit: MonitorUnit,
): MonitorCandidate | null {
  const unitLen = unit === "h" ? HOUR_MS : DAY_MS;
  const elapsed = nowMs - sinceMs;
  const level = levelFor(elapsed, threshold * unitLen);
  if (level === 0) return null;
  const value = wholeUnits(elapsed, unitLen);
  return {
    code,
    fingerprint: monitorFingerprint(code, orderId),
    orderId,
    shipmentId,
    sinceMs,
    level,
    value,
    threshold,
    unit,
    params: unit === "h" ? { hours: value, threshold } : { days: value, threshold },
  };
}

function statusCandidate(code: DeliveryMonitorCode, orderId: string, shipmentId: string, sinceMs: number, carrier: string, carrierCode: string | null): MonitorCandidate {
  return {
    code,
    fingerprint: monitorFingerprint(code, orderId),
    orderId,
    shipmentId,
    sinceMs,
    level: 1,
    value: null,
    threshold: null,
    unit: null,
    params: { carrier, code: carrierCode && carrierCode.trim() ? carrierCode.trim().slice(0, 20) : "—" },
  };
}

async function collectNoWaybill(tx: DbOrTx, s: MonitoringSettings, now: Date, defaultCarrier: string | null, limit: number, out: Collected): Promise<void> {
  const min = minThresholdMs(s, "noWaybillHours");
  if (min === null) return;
  const since = sql`greatest(${orders.placedAt}, ${orders.createdAt})`;
  const rows = await tx
    .select({ orderId: orders.id, country: orders.shipCountryCode, sinceMs: epochMs(since) })
    .from(orders)
    .where(
      and(
        inArray(orders.status, [...PRE_HANDOVER_ORDER_STATUSES]),
        sql`${since} <= ${ts(new Date(now.getTime() - min))}`,
        sql`lower(${orders.financialStatus}) not in ('refunded', 'voided')`,
        sql`not (coalesce(${orders.fulfillmentStatus}, '') in ('fulfilled', 'fulfillment_not_required') or (coalesce(${orders.fulfillmentStatus}, '') = 'partially_fulfilled' and coalesce(${orders.shopifyShippableFulfilled}, true)))`,
        sql`not exists (select 1 from ${shipments} s where s.order_id = ${orders.id} and s.status in ${list(ACTIVE_SHIPMENT)})`,
      ),
    )
    .orderBy(since, orders.id)
    .limit(limit + 1);
  if (rows.length > limit) {
    rows.length = limit;
    out.capped.push("MONITOR_NO_WAYBILL");
  } else out.evaluated.add("MONITOR_NO_WAYBILL");
  for (const r of rows) {
    const th = effectiveThresholds(s, countryOf(r.country), defaultCarrier);
    const c = durationCandidate("MONITOR_NO_WAYBILL", r.orderId, null, r.sinceMs, now.getTime(), th.noWaybillHours, "h");
    if (c) out.candidates.push(c);
  }
}

async function collectNotHandedOver(tx: DbOrTx, s: MonitoringSettings, now: Date, outage: ReadonlyMap<string, number>, limit: number, out: Collected): Promise<void> {
  const min = minThresholdMs(s, "notHandedOverHours");
  if (min === null) return;
  const rows = await tx
    .select({
      orderId: orders.id,
      shipmentId: shipments.id,
      carrier: shipments.carrierCode,
      country: orders.shipCountryCode,
      sinceMs: epochMs(sql`${shipments.createdAt}`),
    })
    .from(shipments)
    .innerJoin(orders, eq(orders.id, shipments.orderId))
    .where(
      and(
        eq(shipments.status, "created"),
        sql`${shipments.handedOverAt} is null`,
        inArray(orders.status, [...PRE_HANDOVER_ORDER_STATUSES]),
        sql`${shipments.createdAt} <= ${ts(new Date(now.getTime() - min))}`,
      ),
    )
    .orderBy(shipments.createdAt, shipments.id)
    .limit(limit + 1);
  if (rows.length > limit) {
    rows.length = limit;
    out.capped.push("MONITOR_NOT_HANDED_OVER");
  } else out.evaluated.add("MONITOR_NOT_HANDED_OVER");
  for (const r of rows) {
    const th = effectiveThresholds(s, countryOf(r.country), r.carrier);
    const c = durationCandidate("MONITOR_NOT_HANDED_OVER", r.orderId, r.shipmentId, r.sinceMs, dataNowMs(outage, r.carrier, now.getTime()), th.notHandedOverHours, "h");
    if (c) out.candidates.push(c);
  }
}

const TRACKING_CODES: readonly MonitoringCode[] = [
  "MONITOR_CUSTOMS_STUCK",
  "MONITOR_TRACKING_STALE",
  "MONITOR_DELIVERY_OVERDUE",
  "DELIVERY_REFUSED",
  "PARCEL_RETURNING",
  "PARCEL_LOST",
];

async function collectTracking(
  tx: DbOrTx,
  s: MonitoringSettings,
  now: Date,
  carriers: readonly string[],
  outage: ReadonlyMap<string, number>,
  limit: number,
  out: Collected,
): Promise<void> {
  if (carriers.length === 0) {
    for (const c of TRACKING_CODES) out.evaluated.add(c);
    return;
  }
  const nowMs = now.getTime();
  const minCustoms = minThresholdMs(s, "customsDays") ?? Number.POSITIVE_INFINITY;
  const minStale = minThresholdMs(s, "staleDays") ?? Number.POSITIVE_INFINITY;
  const minDelivery = minThresholdMs(s, "deliveryDays");
  const statusCodes = [...new Set([...Object.values(CARRIER_REFUSAL_CODES).flat(), ...Object.values(CARRIER_RETURN_CODES).flat()])];
  const before = (ms: number) => ts(new Date(Number.isFinite(ms) ? nowMs - ms : 0));
  const lastNonCustoms = sql`(select max(e2.occurred_at) from shipment_tracking_events e2 where e2.shipment_id = ${shipments.id} and e2.status <> 'customs')`;
  const customsSince = sql`(select min(e.occurred_at) from shipment_tracking_events e where e.shipment_id = ${shipments.id} and e.status = 'customs'
    and e.occurred_at > coalesce(${lastNonCustoms}, '-infinity'::timestamptz))`;
  // Код першої події відмови / повернення в історії (для тексту проблеми: поточний код уже може бути іншим).
  const markerCode =
    statusCodes.length > 0
      ? sql<string | null>`(select e.code from shipment_tracking_events e where e.shipment_id = ${shipments.id} and e.code in ${list(statusCodes)}
          order by e.occurred_at asc limit 1)`
      : sql<string | null>`null::text`;
  const persistentReturn = sql`(${shipments.returnDetectedAt} is not null or ${shipments.trackingStatus} = 'returning')`;
  const rows = await tx
    .select({
      orderId: orders.id,
      shipmentId: shipments.id,
      carrier: shipments.carrierCode,
      country: orders.shipCountryCode,
      trackingStatus: shipments.trackingStatus,
      carrierStatusCode: shipments.carrierStatusCode,
      returnReason: shipments.returnReason,
      returnDetectedMs: epochMsOrNull(sql`${shipments.returnDetectedAt}`),
      markerCode: sql<string | null>`case when ${persistentReturn} then ${markerCode} end`,
      statusAtMs: epochMsOrNull(sql`${shipments.carrierStatusAt}`),
      handedOverMs: epochMsOrNull(sql`${shipments.handedOverAt}`),
      customsSinceMs: epochMsOrNull(sql`case when ${shipments.trackingStatus} = 'customs' then ${customsSince} end`),
    })
    .from(shipments)
    .innerJoin(orders, eq(orders.id, shipments.orderId))
    .where(
      and(
        eq(shipments.status, "created"),
        inArray(shipments.carrierCode, [...carriers]),
        inArray(orders.status, [...IN_TRANSIT_ORDER_STATUSES]),
        sql`${shipments.deliveredAt} is null`,
        sql`coalesce(${shipments.trackingStatus}, '') not in ('delivered', 'returned', 'cancelled')`,
        sql`(${shipments.trackingStatus} in ('customs', 'lost') or ${persistentReturn}
          ${statusCodes.length > 0 ? sql`or ${shipments.carrierStatusCode} in ${list(statusCodes)}` : sql``}
          or coalesce(${shipments.carrierStatusAt}, ${shipments.handedOverAt}) <= ${before(Math.min(minStale, minCustoms))}
          ${minDelivery !== null ? sql`or ${shipments.handedOverAt} <= ${before(minDelivery)}` : sql``})`,
      ),
    )
    .orderBy(shipments.handedOverAt, shipments.id)
    .limit(limit + 1);
  if (rows.length > limit) {
    rows.length = limit;
    out.capped.push(...TRACKING_CODES);
  } else for (const c of TRACKING_CODES) out.evaluated.add(c);

  for (const r of rows) {
    const carrierStatus = (r.carrierStatusCode ?? "").trim();
    const statusSince = r.statusAtMs ?? r.handedOverMs;
    if (r.trackingStatus === "lost") {
      out.candidates.push(statusCandidate("PARCEL_LOST", r.orderId, r.shipmentId, statusSince ?? nowMs, r.carrier, carrierStatus || null));
      continue;
    }
    const refusalCodes = CARRIER_REFUSAL_CODES[r.carrier] ?? [];
    const returnCodes = CARRIER_RETURN_CODES[r.carrier] ?? [];
    // Код для тексту: перша подія відмови / повернення в історії, інакше поточний — лише якщо він того ж виду.
    const codeOf = (codes: readonly string[]) => [r.markerCode?.trim(), carrierStatus].find((c) => c && codes.includes(c)) ?? null;
    // Збережені ознаки повернення (сервіс відстеження) — головне джерело: поточний код змінюється дорогою назад.
    const returnReason = isTrackingReturnReason(r.returnReason) ? r.returnReason : null;
    if (returnReason || r.trackingStatus === "returning") {
      const since = r.returnDetectedMs ?? statusSince ?? nowMs;
      if (returnReason === "refused") out.candidates.push(statusCandidate("DELIVERY_REFUSED", r.orderId, r.shipmentId, since, r.carrier, codeOf(refusalCodes)));
      else out.candidates.push(statusCandidate("PARCEL_RETURNING", r.orderId, r.shipmentId, since, r.carrier, codeOf(returnCodes) ?? codeOf(refusalCodes)));
      continue;
    }
    // Запасний шлях: відправлення без збережених ознак (напр. ще не опитане після оновлення) — за поточним кодом.
    if (carrierStatus && refusalCodes.includes(carrierStatus)) {
      out.candidates.push(statusCandidate("DELIVERY_REFUSED", r.orderId, r.shipmentId, statusSince ?? nowMs, r.carrier, carrierStatus));
      continue;
    }
    if (carrierStatus && returnCodes.includes(carrierStatus)) {
      out.candidates.push(statusCandidate("PARCEL_RETURNING", r.orderId, r.shipmentId, statusSince ?? nowMs, r.carrier, carrierStatus));
      continue;
    }
    const th: EffectiveThresholds = effectiveThresholds(s, countryOf(r.country), r.carrier);
    // Збій опитування перевізника: умови тривалості — станом на початок збою (нових даних немає не через посилку).
    const dataNow = dataNowMs(outage, r.carrier, nowMs);
    if (r.trackingStatus === "customs") {
      const since = r.customsSinceMs ?? statusSince;
      const c = since === null ? null : durationCandidate("MONITOR_CUSTOMS_STUCK", r.orderId, r.shipmentId, since, dataNow, th.customsDays, "d");
      if (c) out.candidates.push(c);
    } else if (statusSince !== null) {
      const c = durationCandidate("MONITOR_TRACKING_STALE", r.orderId, r.shipmentId, statusSince, dataNow, th.staleDays, "d");
      if (c) out.candidates.push(c);
    }
    if (th.deliveryDays !== null && r.handedOverMs !== null) {
      const c = durationCandidate("MONITOR_DELIVERY_OVERDUE", r.orderId, r.shipmentId, r.handedOverMs, dataNow, th.deliveryDays, "d");
      if (c) out.candidates.push(c);
    }
  }
}

export interface IntegrationHealth {
  integration: MonitoredIntegration;
  /** Збоїв у вікні. */
  count: number;
  firstMs: number | null;
  lastMs: number | null;
}

/** Збої інтеграцій за вікно (три агрегатні запити). */
export async function loadIntegrationHealth(db: DbOrTx, now: Date): Promise<IntegrationHealth[]> {
  const from = new Date(now.getTime() - INTEGRATION_WINDOW_HOURS * HOUR_MS);
  const acc = new Map<MonitoredIntegration, IntegrationHealth>(
    MONITORED_INTEGRATIONS.map((i) => [i, { integration: i, count: 0, firstMs: null, lastMs: null }]),
  );
  const add = (i: MonitoredIntegration | null, n: number, first: number | null, last: number | null) => {
    if (!i || !(n > 0)) return;
    const h = acc.get(i)!;
    h.count += n;
    if (first !== null) h.firstMs = h.firstMs === null ? first : Math.min(h.firstMs, first);
    if (last !== null) h.lastMs = h.lastMs === null ? last : Math.max(h.lastMs, last);
  };

  const jobRows = await db
    .select({
      type: jobs.type,
      failures: sql<number>`sum(greatest(${jobs.attempts}, 1))::int`.mapWith(Number),
      firstMs: epochMsOrNull(sql`min(${jobs.updatedAt})`),
      lastMs: epochMsOrNull(sql`max(${jobs.updatedAt})`),
    })
    .from(jobs)
    .where(
      and(
        sql`${jobs.updatedAt} >= ${ts(from)}`,
        sql`(${jobs.status} = 'dead' or (${jobs.status} = 'queued' and ${jobs.lastError} is not null)
          or (${jobs.status} = 'failed' and starts_with(${jobs.lastError}, ${JOB_SUPERSEDED_ERROR_PREFIX})
            and not exists (select 1 from jobs later where later.type = ${jobs.type} and later.dedupe_key = ${jobs.dedupeKey}
              and later.status = 'succeeded' and later.updated_at > ${jobs.updatedAt})))`,
        sql`(${jobs.type} like 'shopify.%' or ${jobs.type} like 'inventory.%' or ${jobs.type} like 'tracking.%' or ${jobs.type} = 'messenger.outbox')`,
      ),
    )
    .groupBy(jobs.type);
  for (const r of jobRows) add(integrationOfJobType(r.type), r.failures, r.firstMs, r.lastMs);

  const carrierRows = rowsOf(
    await db.execute(sql`
      select count(*)::int as n, (extract(epoch from min(at)) * 1000)::float8 as first_ms, (extract(epoch from max(at)) * 1000)::float8 as last_ms
      from (
        select ${issues.createdAt} as at from ${issues} where ${issues.code} = 'CARRIER_UNAVAILABLE' and ${issues.createdAt} >= ${ts(from)}
        union all
        select ${auditLog.createdAt} as at from ${auditLog} where ${auditLog.entityType} = ${TRACKING_POLL_ENTITY}
          and ${auditLog.action} = ${TRACKING_POLL_FAILED} and ${auditLog.createdAt} >= ${ts(from)}
        union all
        select ${shipments.updatedAt} as at from ${shipments} where ${shipments.status} = 'unknown' and ${shipments.updatedAt} >= ${ts(from)}
      ) x`),
  );
  const c = carrierRows[0];
  if (c) add("carrier", Number(c.n ?? 0), c.first_ms === null || c.first_ms === undefined ? null : Number(c.first_ms), c.last_ms === null || c.last_ms === undefined ? null : Number(c.last_ms));

  const at = sql`greatest(${messengerOutbox.createdAt}, ${messengerOutbox.nextAttemptAt})`;
  const [o] = await db
    .select({
      n: sql<number>`count(*)::int`.mapWith(Number),
      firstMs: epochMsOrNull(sql`min(${at})`),
      lastMs: epochMsOrNull(sql`max(${at})`),
    })
    .from(messengerOutbox)
    .where(
      sql`((${messengerOutbox.status} = 'failed' and coalesce(${messengerOutbox.errorCode}, '') not in ${list(OUTBOX_INTERNAL_ERRORS)} and ${at} >= ${ts(from)})
        or (${messengerOutbox.status} = 'pending' and ${messengerOutbox.attempts} >= 1 and ${messengerOutbox.errorCode} is not null
          and ${messengerOutbox.errorCode} <> 'rate_limited'))`,
    );
  if (o) add("telegram", o.n, o.firstMs, o.lastMs);
  return [...acc.values()];
}

function integrationCandidates(health: readonly IntegrationHealth[], openFingerprints: ReadonlySet<string>, nowMs: number): MonitorCandidate[] {
  const out: MonitorCandidate[] = [];
  for (const h of health) {
    const fingerprint = integrationFingerprint(h.integration);
    // Відкриття — від порогу; відкрита лишається, поки у вікні є хоч один збій (без «мерехтіння» біля порогу).
    const open = openFingerprints.has(fingerprint);
    if (h.count < (open ? 1 : INTEGRATION_FAILURE_THRESHOLD)) continue;
    out.push({
      code: "INTEGRATION_ERROR",
      fingerprint,
      orderId: null,
      shipmentId: null,
      sinceMs: h.firstMs ?? nowMs,
      level: Math.max(1, levelFor(h.count, INTEGRATION_FAILURE_THRESHOLD)),
      value: h.count,
      threshold: INTEGRATION_FAILURE_THRESHOLD,
      unit: "count",
      params: {
        count: h.count,
        hours: INTEGRATION_WINDOW_HOURS,
        threshold: INTEGRATION_FAILURE_THRESHOLD,
        lastAt: new Date(h.lastMs ?? nowMs).toISOString(),
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Запис
// ---------------------------------------------------------------------------------------------------------------------

interface OpenIssueRow {
  id: string;
  code: string;
  fingerprint: string;
  orderId: string | null;
  level: number;
  /** Перевізник накладної проблеми (умови відстеження); null — без накладної. */
  carrier: string | null;
}

interface ClosedIssueRow {
  id: string;
  fingerprint: string;
  orderId: string | null;
  level: number;
  closedMs: number;
}

interface IssueUpdate {
  id: string;
  level: number;
  priority: number;
  params: Record<string, string | number>;
  /** Накладна умови зараз (переоформлена накладна — нова); null — без накладної (лишається збережена). */
  shipmentId: string | null;
  /** Зміна стану (рівень): updated_at = now. */
  bump: boolean;
}

/** Пакетне оновлення відкритих проблем (один UPDATE … FROM VALUES на ≤ 500 рядків). */
async function updateOpenIssues(tx: DbOrTx, rows: readonly IssueUpdate[], now: Date): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const values = sql.join(
      chunk.map(
        (r) =>
          sql`(${r.id}::uuid, ${r.level}::smallint, ${r.priority}::smallint, ${JSON.stringify(r.params)}::jsonb, ${r.shipmentId}::uuid, ${r.bump}::boolean)`,
      ),
      sql`, `,
    );
    await tx.execute(sql`
      update ${issues} as i set
        level = v.level, priority = v.priority, params = v.params, last_seen_at = ${ts(now)},
        shipment_id = coalesce(v.shipment_id, i.shipment_id),
        updated_at = case when v.bump then ${ts(now)} else i.updated_at end
      from (values ${values}) as v(id, level, priority, params, shipment_id, bump)
      where i.id = v.id and i.status = 'open'`);
  }
}

function eventParams(c: MonitorCandidate, extra: Record<string, number> = {}): Record<string, string | number | null> {
  return { level: c.level, value: c.value, threshold: c.threshold, unit: c.unit, ...extra };
}

/** Один прохід детектора. */
export async function runMonitoringDetector(ctx: ServiceContext, opts: DetectOptions = {}): Promise<DetectSummary> {
  const summary: DetectSummary = { skipped: null, opened: 0, reopened: 0, worsened: 0, improved: 0, resolved: 0, unchanged: 0, suppressed: 0, capped: [] };
  const settings = opts.settings ?? (await getSetting(ctx.db, "monitoring"));
  if (!settings.enabled) return { ...summary, skipped: "disabled" };
  const now = ctx.now();
  const nowMs = now.getTime();
  const limit = Math.max(1, opts.candidateLimit ?? MONITOR_CANDIDATE_LIMIT);
  // Автоматичне відстеження вимкнене власником (tracking.enabled = false) — статуси не оновлюються, тож умови
  // відстеження не оцінюються (як для перевізника без відстеження: відкриті проблеми автоматично не закриваються).
  const carriers = opts.trackingCarrierCodes ?? ((await getSetting(ctx.db, "tracking")).enabled ? trackingCarrierCodesOf(ctx) : []);
  const defaultCarrier = ctx.carriers.getDefault()?.code ?? null;

  const result = await ctx.db.transaction(async (tx) => {
    const [lock] = rowsOf(await tx.execute(sql`select pg_try_advisory_xact_lock(hashtext(${DETECT_LOCK_KEY})) as ok`));
    if (!lock || (lock.ok !== true && lock.ok !== "t")) return { ...summary, skipped: "locked" as const };

    const open: OpenIssueRow[] = await tx
      .select({
        id: issues.id,
        code: issues.code,
        fingerprint: issues.fingerprint,
        orderId: issues.orderId,
        level: issues.level,
        carrier: shipments.carrierCode,
      })
      .from(issues)
      .leftJoin(shipments, eq(shipments.id, issues.shipmentId))
      .where(and(eq(issues.status, "open"), inArray(issues.code, [...MONITORING_ISSUE_CODES])));
    const openByFp = new Map(open.map((o) => [o.fingerprint, o]));

    const collected: Collected = { candidates: [], evaluated: new Set(), capped: [] };
    const outage = await trackingOutageStarts(tx, carriers);
    await collectNoWaybill(tx, settings, now, defaultCarrier, limit, collected);
    await collectNotHandedOver(tx, settings, now, outage, limit, collected);
    await collectTracking(tx, settings, now, carriers, outage, limit, collected);
    collected.candidates.push(...integrationCandidates(await loadIntegrationHealth(tx, now), new Set(openByFp.keys()), nowMs));
    collected.evaluated.add("INTEGRATION_ERROR");
    for (const code of collected.capped) logger.warn("monitoring.detect_capped", { code, limit });

    // Одна умова на fingerprint (перший кандидат — найстаріший).
    const byFp = new Map<string, MonitorCandidate>();
    for (const c of collected.candidates) if (!byFp.has(c.fingerprint)) byFp.set(c.fingerprint, c);

    // Закриті людиною проблеми тих самих умов (правило «приховано — не відкривати без погіршення»).
    const fresh = [...byFp.values()].filter((c) => !openByFp.has(c.fingerprint));
    const closedByFp = new Map<string, ClosedIssueRow>();
    for (let i = 0; i < fresh.length; i += 500) {
      const fps = fresh.slice(i, i + 500).map((c) => c.fingerprint);
      const rows = await tx
        .selectDistinctOn([issues.fingerprint], {
          id: issues.id,
          fingerprint: issues.fingerprint,
          orderId: issues.orderId,
          level: issues.level,
          closedMs: epochMs(sql`coalesce(${issues.resolvedAt}, ${issues.updatedAt})`),
        })
        .from(issues)
        .where(and(inArray(issues.fingerprint, fps), inArray(issues.status, ["resolved", "dismissed"]), sql`coalesce(${issues.resolvedBy}, '') <> ${SYSTEM_ACTOR.id}`))
        .orderBy(issues.fingerprint, sql`coalesce(${issues.resolvedAt}, ${issues.updatedAt}) desc`);
      for (const r of rows) closedByFp.set(r.fingerprint, r);
    }

    const events: IssueEventInput[] = [];
    const updates: IssueUpdate[] = [];
    const inserts: MonitorCandidate[] = [];
    const reopen: Array<{ c: MonitorCandidate; closed: ClosedIssueRow }> = [];

    for (const c of byFp.values()) {
      const existing = openByFp.get(c.fingerprint);
      const priority = priorityFor(c.code, c.level);
      if (existing) {
        const changed = existing.level !== c.level;
        updates.push({ id: existing.id, level: c.level, priority, params: c.params, shipmentId: c.shipmentId, bump: changed });
        if (changed) {
          const worse = c.level > existing.level;
          if (worse) summary.worsened++;
          else summary.improved++;
          events.push({ issueId: existing.id, orderId: existing.orderId, type: worse ? "worsened" : "improved", actor: SYSTEM_ACTOR, params: eventParams(c, { previousLevel: existing.level }), at: now });
        } else summary.unchanged++;
        continue;
      }
      const closed = closedByFp.get(c.fingerprint);
      if (closed && closed.closedMs >= c.sinceMs) {
        if (c.level > closed.level) reopen.push({ c, closed });
        else summary.suppressed++;
        continue;
      }
      inserts.push(c);
    }

    // Умова зникла → автоматично закрито (лише коди, оцінені повністю в цьому проході). Проблеми відстеження накладної
    // перевізника, який зараз не вміє відстеження (адаптер не зареєстровано / без ключа), не закриваються: їхню умову
    // цей прохід не перевіряв (закриє людина або наступний прохід, коли перевізник повернеться).
    const trackingCarriers = new Set(carriers);
    const gone = open.filter(
      (o) =>
        !byFp.has(o.fingerprint) &&
        collected.evaluated.has(o.code as MonitoringCode) &&
        (!TRACKING_CODES.includes(o.code as MonitoringCode) || o.carrier === null || trackingCarriers.has(o.carrier)),
    );

    await updateOpenIssues(tx, updates, now);

    for (const { c, closed } of reopen) {
      const [row] = await tx
        .update(issues)
        .set({
          status: "open",
          level: c.level,
          priority: priorityFor(c.code, c.level),
          params: c.params,
          shipmentId: c.shipmentId,
          lastSeenAt: now,
          updatedAt: now,
          resolvedAt: null,
          resolvedBy: null,
          resolution: null,
          notifiedAt: null,
        })
        .where(and(eq(issues.id, closed.id), ne(issues.status, "open")))
        .returning({ id: issues.id });
      if (!row) continue;
      summary.reopened++;
      events.push({ issueId: closed.id, orderId: closed.orderId, type: "reopened", actor: SYSTEM_ACTOR, params: eventParams(c, { previousLevel: closed.level }), at: now });
    }

    for (let i = 0; i < inserts.length; i += 500) {
      const chunk = inserts.slice(i, i + 500);
      const rows = await tx
        .insert(issues)
        .values(
          chunk.map((c) => ({
            orderId: c.orderId,
            shipmentId: c.shipmentId,
            code: c.code,
            severity: severityFor(c.code),
            status: "open" as const,
            field: null,
            params: c.params,
            fingerprint: c.fingerprint,
            priority: priorityFor(c.code, c.level),
            level: c.level,
            lastSeenAt: now,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .onConflictDoNothing()
        .returning({ id: issues.id, fingerprint: issues.fingerprint, orderId: issues.orderId });
      const byFingerprint = new Map(chunk.map((c) => [c.fingerprint, c]));
      for (const r of rows) {
        const c = byFingerprint.get(r.fingerprint);
        if (!c) continue;
        summary.opened++;
        events.push({ issueId: r.id, orderId: r.orderId, type: "opened", actor: SYSTEM_ACTOR, params: eventParams(c), at: now });
      }
    }

    if (gone.length > 0) {
      const ids = gone.map((g) => g.id);
      for (let i = 0; i < ids.length; i += 500) {
        const closedRows = await tx
          .update(issues)
          .set({ status: "resolved", resolvedAt: now, resolvedBy: SYSTEM_ACTOR.id, resolution: "auto_resolved", updatedAt: now })
          .where(and(inArray(issues.id, ids.slice(i, i + 500)), eq(issues.status, "open")))
          .returning({ id: issues.id, orderId: issues.orderId, level: issues.level });
        for (const r of closedRows) {
          summary.resolved++;
          events.push({ issueId: r.id, orderId: r.orderId, type: "auto_resolved", actor: SYSTEM_ACTOR, params: { level: r.level }, at: now });
        }
      }
    }

    await addIssueEvents(tx, events);
    return { ...summary, capped: collected.capped };
  });

  if (result.skipped === null && (result.opened || result.reopened || result.worsened || result.improved || result.resolved)) {
    logger.info("monitoring.detect", {
      opened: result.opened,
      reopened: result.reopened,
      worsened: result.worsened,
      improved: result.improved,
      resolved: result.resolved,
      unchanged: result.unchanged,
      suppressed: result.suppressed,
    });
  }
  return result;
}

/** Кількість змін стану проходу (для «насоса» демо й журналу). */
export function detectChanges(s: DetectSummary): number {
  return s.opened + s.reopened + s.worsened + s.improved + s.resolved;
}
