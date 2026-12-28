/**
 * Захист від ДРУГОЇ накладної, коли першу зроблено ПОЗА застосунком: в іншому застосунку магазину або вручну в кабінеті
 * Nova Post. Друга накладна — той самий товар поїхав би двічі. Рішення ухвалює createWaybill під блокуванням рядка
 * замовлення (для будь-якого джерела); перевірка перед створенням, масовий перегляд, бот і сторінка показують те саме.
 *
 * Звідки застосунок знає про чужу накладну:
 * - order_external_waybills — номери відстеження, які інший застосунок записав у виконання замовлення в Shopify;
 * - стан кабінету Nova Post (carrier-review/cabinet-state.server.ts): накладні не цього застосунку й замовлення, яким
 *   вони належать (certain) або на які лише схожі.
 *
 * Рівень 1 (завжди, без мережі): база й останній збережений стан кабінету. Рівень 2 (лише справжній перевізник, який уміє
 * створювати): кабінет щойно прочитано (≤ CABINET_FRESH_MS) і прочитане сягає дати замовлення — інакше накладна НЕ
 * створюється: зайва відмова коштує кількох хвилин, дубль — другої посилки. Тестовий перевізник і демо мережі не чіпають.
 *
 * Не рахуються: накладні, які застосунок створив сам через API (у будь-якому стані — ними займається createWaybill),
 * видалені в кабінеті й ті, про які вже вирішив власник (acceptExternalWaybills). Номер, прив'язаний людиною вручну й
 * відв'язаний, рахується далі: інакше два натискання менеджера замінили б рішення власника.
 *
 * Номери накладних — повністю лише на сторінці замовлення; у результатах, масових списках, боті й журналі — замасковані
 * (maskedNumbers) або кількістю.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db, DbOrTx } from "~/db/client.server";
import { orderChanges, orderExternalWaybills, shipmentEvents, shipments } from "~/db/schema";
import { isOrderFulfilledInShopify, isShipped } from "~/domain/order-status";
import { requirePermission } from "~/domain/permissions";
import type { CarrierAdapter } from "~/integrations/carriers/types";
import { ConflictError, DomainError } from "~/lib/errors";
import { logger, redact } from "~/lib/logger.server";
import { writeAudit } from "~/modules/audit/audit.server";
import { cabinetCovers, loadCabinetState, type CabinetState } from "~/modules/carrier-review/cabinet-state.server";
import { refreshCabinet } from "~/modules/carrier-review/cabinet.server";
import { normalizedNumbers } from "~/modules/carrier-review/waybill-match.server";
import { loadOrderRow, type OrderRow } from "~/modules/orders/repository.server";
import { MAX_OVERRIDE_REASON_LENGTH } from "~/modules/packing/constants";
import { shopifyLinesPending } from "~/modules/shopify-sync/pending-lines.server";
import type { ServiceContext } from "~/server/types";

/** Старіший стан кабінету перед створенням справжньої накладної читається знову (один раз на всю масову операцію ≤ 3 хв). */
export const CABINET_FRESH_MS = 3 * 60_000;
/** Після невдалого читання кабінету наступна спроба — не раніше: масова операція не чекає його на кожному замовленні. */
export const CABINET_RETRY_MS = 60_000;
/** Найдовше очікування читання перед створенням. Саме читання триває далі й збереже стан для наступної спроби. */
export const CABINET_WAIT_MS = 30_000;

/** order_changes.field рішення власника: new_value — номер накладної, зробленої поза застосунком, або CABINET_CHECKED. */
export const EXTERNAL_DECISION_FIELD = "waybill.external";
/** Перевірити кабінет не вдалося (не відповів або список не сягає дати замовлення), і власник переглянув його сам: накладної там немає. */
export const CABINET_CHECKED = "cabinet_checked";
export const CABINET_CHECKED_TTL_MS = 30 * 60_000;
export const EXTERNAL_REASON_MIN = 5;

/** Що відомо про кабінет Nova Post на момент рішення. */
export interface CabinetEvidence {
  state: CabinetState | null;
  /**
   * not_required — перевізник тестовий або не створює накладних: вистачає збереженого стану; ok — щойно прочитано;
   * failed — прочитати не вдалося: «накладної немає» стверджувати не можна.
   */
  live: "not_required" | "ok" | "failed";
}

export interface ExternalWaybillCheck {
  kind: "clear" | "exists" | "possible" | "unavailable";
  /** Належать замовленню: номер із виконання Shopify або зіставлена накладна кабінету. */
  certain: string[];
  /** Лише схожі на це замовлення (формат номера не доведено або підходить кілька замовлень). */
  possible: string[];
}

export interface ExternalCheckOptions {
  /**
   * Нова накладна ЗАМІНЮЄ накладну застосунку (переоформлення) або застосунок свою вже має: посилок не більшає, тож
   * давніші рішення власника діють. Без цього рішення діє на одну нову накладну.
   */
  replacing?: boolean;
}

type CheckedOrder = Pick<OrderRow, "id" | "placedAt">;

/** Збережений стан кабінету — без мережі (сторінка, перевірка перед створенням, масовий перегляд, бот). */
export async function savedCabinet(ctx: Pick<ServiceContext, "db" | "mode">): Promise<CabinetEvidence> {
  return { state: await loadCabinetState(ctx), live: "not_required" };
}

// ---------------------------------------------------------------------------------------------------------------
// Рівень 2: щойно прочитаний кабінет
// ---------------------------------------------------------------------------------------------------------------

/** Одне читання на процес (ключ — база): паралельні створення чекають його, а не читають кожне своє. */
const running = new WeakMap<Db, Promise<boolean>>();
const failedAt = new WeakMap<Db, number>();

function readCabinetOnce(ctx: ServiceContext): Promise<boolean> {
  const current = running.get(ctx.db);
  if (current) return current;
  const startedAt = ctx.now().getTime();
  const failed = failedAt.get(ctx.db);
  if (failed !== undefined && Math.abs(startedAt - failed) < CABINET_RETRY_MS) return Promise.resolve(false);
  const read = refreshCabinet(ctx)
    // Відповідь, яка нічого не доводить (раптом порожній кабінет), моменту стану не змінює (mergeCabinetState) — це теж збій,
    // інакше масова операція читала б кабінет на кожному замовленні.
    .then(async (r) => r.ok && Date.parse((await loadCabinetState(ctx))?.readAt ?? "") >= startedAt)
    .catch((error: unknown) => {
      logger.error("waybill.cabinet_check_failed", { error });
      return false;
    })
    .then((ok) => {
      if (ok) failedAt.delete(ctx.db);
      else failedAt.set(ctx.db, ctx.now().getTime());
      return ok;
    })
    .finally(() => running.delete(ctx.db));
  running.set(ctx.db, read);
  return read;
}

async function withinWait(read: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), CABINET_WAIT_MS);
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Спроба застосунку, відповідь на яку загубилася, а людина підтвердила «не створено» (confirmNotCreated у waybill.server.ts).
 * Вона могла помилитися — тож кабінет, прочитаний (або переглянутий власником) до цього підтвердження, нічого не доводить:
 * загублена накладна з'явилася вже після читання.
 */
const lostAttempt = and(eq(shipments.status, "failed"), eq(shipments.lastError, "confirmed_not_created_manually"));

/**
 * Кабінет, прочитаний раніше за цей момент, про замовлення нічого не каже: його ще не було (оформлено або надійшло в застосунок
 * пізніше — накладну тоді не було з чим зіставити), номер ще не прив'язали вручну (накладну без номера замовлення з ним
 * пов'язує лише прив'язка — а зняття прив'язки чи переоформлення її не видаляє) або спроба застосунку ще не загубилася.
 */
async function knownFrom(db: Db, order: Pick<OrderRow, "id" | "placedAt" | "createdAt">, now: Date): Promise<Date> {
  const [link] = await db
    .select({ at: shipmentEvents.createdAt })
    .from(shipmentEvents)
    .innerJoin(shipments, eq(shipments.id, shipmentEvents.shipmentId))
    .where(and(eq(shipments.orderId, order.id), eq(shipmentEvents.type, "manually_linked")))
    .orderBy(desc(shipmentEvents.createdAt))
    .limit(1);
  const lost = await db.select({ at: shipments.updatedAt }).from(shipments).where(and(eq(shipments.orderId, order.id), lostAttempt));
  // createdAt ставить годинник бази: якщо він трохи поспішає, вимагаємо читання «зараз», а не з майбутнього.
  const moments = [order.placedAt.getTime(), Math.min(order.createdAt.getTime(), now.getTime()), ...(link ? [link.at.getTime()] : []), ...lost.map((l) => l.at.getTime())];
  return new Date(Math.max(...moments));
}

function isFresh(state: CabinetState | null, from: Date, now: Date): boolean {
  const readAt = state ? Date.parse(state.readAt) : NaN;
  return Math.abs(now.getTime() - readAt) <= CABINET_FRESH_MS && from.getTime() <= readAt;
}

/** createWaybill і так відхилить це замовлення або поверне наявну накладну — питати кабінет немає про що. */
async function alreadySettled(db: Db, order: OrderRow): Promise<boolean> {
  if (order.status !== "awaiting_review" || shopifyLinesPending(order) || isOrderFulfilledInShopify(order)) return true;
  const [active] = await db
    .select({ id: shipments.id })
    .from(shipments)
    .where(and(eq(shipments.orderId, order.id), inArray(shipments.status, ["creating", "created", "unknown"])))
    .limit(1);
  return Boolean(active);
}

/**
 * Стан кабінету для рішення createWaybill / reissueWaybill. Викликати ДО транзакції: мережа не повинна тримати блокування
 * замовлення. Запит (лише GET) — тільки для справжнього перевізника (carrier — той, що створюватиме), який уміє створювати
 * накладні, коли збережений стан старіший за CABINET_FRESH_MS. replacing — переоформлення: активна накладна є, а решту умов
 * перевірив викликач.
 */
export async function cabinetForCreation(
  ctx: ServiceContext,
  orderId: string,
  carrier: CarrierAdapter | null | undefined,
  opts: { replacing?: boolean } = {},
): Promise<CabinetEvidence> {
  const state = await loadCabinetState(ctx);
  if (carrier?.mode !== "live" || !carrier.capabilities.createShipment) return { state, live: "not_required" };
  const order = await loadOrderRow(ctx.db, orderId);
  const from = await knownFrom(ctx.db, order, ctx.now());
  if (isFresh(state, from, ctx.now())) return { state, live: "ok" };
  if (!opts.replacing && (await alreadySettled(ctx.db, order))) return { state, live: "failed" };
  // Стан — перед кожним читанням: поки тут читалося замовлення, кабінет міг уже прочитати інший запит. Друге читання — якщо
  // дочекалися чужого, яке почалося ще до цього замовлення.
  for (let attempt = 0; attempt <= 2; attempt++) {
    const latest = await loadCabinetState(ctx);
    if (isFresh(latest, from, ctx.now())) return { state: latest, live: "ok" };
    if (attempt === 2 || !(await withinWait(readCabinetOnce(ctx)))) break;
  }
  return { state: await loadCabinetState(ctx), live: "failed" };
}

// ---------------------------------------------------------------------------------------------------------------
// Рішення
// ---------------------------------------------------------------------------------------------------------------

/** Та сама ознака, що isManualLink у waybill.server.ts (звідти не імпортується — цикл): накладну створив не застосунок. */
const isManualLink = (s: { carrierShipmentId: string | null; carrierReference: string }) =>
  Boolean(s.carrierShipmentId?.startsWith("manual:")) || s.carrierReference.startsWith("MANUAL-");

interface OwnWaybills {
  numbers: Set<string>;
  /** Скільки накладних застосунок уже створив для замовлення (у будь-якому стані): рішення власника діє на наступну. */
  made: number;
  /** Коли востаннє підтвердили «не створено» для загубленої спроби: перегляд кабінету власником до цього моменту не діє. */
  lostAt: Date | null;
}

async function loadOwnWaybills(db: DbOrTx, orderIds: string[]): Promise<Map<string, OwnWaybills>> {
  const out = new Map<string, OwnWaybills>(orderIds.map((id) => [id, { numbers: new Set(), made: 0, lostAt: null }]));
  const rows = await db
    .select({
      orderId: shipments.orderId,
      waybillNumber: shipments.waybillNumber,
      trackingNumber: shipments.trackingNumber,
      carrierShipmentId: shipments.carrierShipmentId,
      carrierReference: shipments.carrierReference,
      lostAt: sql<Date | null>`case when ${lostAttempt} then ${shipments.updatedAt} end`.mapWith(shipments.updatedAt),
    })
    .from(shipments)
    .where(inArray(shipments.orderId, orderIds));
  for (const row of rows) {
    const own = out.get(row.orderId);
    if (!own || isManualLink(row)) continue;
    if (row.lostAt && (!own.lostAt || row.lostAt > own.lostAt)) own.lostAt = row.lostAt;
    const numbers = normalizedNumbers(row.waybillNumber, row.trackingNumber);
    for (const n of numbers) own.numbers.add(n);
    if (numbers.length > 0) own.made += 1;
  }
  return out;
}

const decisionRule = (made: number) => `${EXTERNAL_DECISION_FIELD}:${made}`;

interface OwnerDecision {
  value: string | null;
  rule: string | null;
  at: Date;
}

async function loadDecisions(db: DbOrTx, orderIds: string[]): Promise<Map<string, OwnerDecision[]>> {
  const out = new Map<string, OwnerDecision[]>();
  const rows = await db
    .select({ orderId: orderChanges.orderId, value: orderChanges.newValue, rule: orderChanges.ruleId, at: orderChanges.createdAt })
    .from(orderChanges)
    .where(and(inArray(orderChanges.orderId, orderIds), eq(orderChanges.field, EXTERNAL_DECISION_FIELD), eq(orderChanges.source, "manual")));
  for (const { orderId, ...decision } of rows) out.set(orderId, [...(out.get(orderId) ?? []), decision]);
  return out;
}

/**
 * Чи є в замовлень накладні, зроблені поза застосунком. Один запит на весь список, якщо чужих накладних немає (звичайний
 * випадок); ще два — лише для замовлень, у яких вони є. Кабінет сюди передають уже прочитаним (cabinetForCreation /
 * savedCabinet), тож функція безпечна всередині транзакції.
 */
export async function externalWaybillChecks(
  db: DbOrTx,
  checked: readonly CheckedOrder[],
  cabinet: CabinetEvidence,
  now: Date,
  opts: ExternalCheckOptions = {},
): Promise<Map<string, ExternalWaybillCheck>> {
  const found = new Map(checked.map((o) => [o.id, { certain: new Set<string>(), possible: new Set<string>() }]));
  if (found.size === 0) return new Map();
  const deleted = new Set(cabinet.state?.deleted ?? []);
  const stored = await db
    .select({ orderId: orderExternalWaybills.orderId, number: orderExternalWaybills.numberNorm })
    .from(orderExternalWaybills)
    .where(inArray(orderExternalWaybills.orderId, [...found.keys()]));
  for (const s of stored) if (!deleted.has(s.number)) found.get(s.orderId)?.certain.add(s.number);
  for (const m of cabinet.state?.matches ?? []) {
    if (deleted.has(m.number)) continue;
    for (const id of m.orderIds) found.get(id)?.[m.certain ? "certain" : "possible"].add(m.number);
  }

  const covered = (o: CheckedOrder) =>
    cabinet.live === "not_required" || (cabinet.live === "ok" && cabinet.state !== null && cabinetCovers(cabinet.state, o.placedAt));
  const affected = checked.filter((o) => {
    const f = found.get(o.id)!;
    return f.certain.size > 0 || f.possible.size > 0 || !covered(o);
  });
  const ids = [...new Set(affected.map((o) => o.id))];
  const own = ids.length > 0 ? await loadOwnWaybills(db, ids) : new Map<string, OwnWaybills>();
  const decisions = ids.length > 0 ? await loadDecisions(db, ids) : new Map<string, OwnerDecision[]>();

  const out = new Map<string, ExternalWaybillCheck>(checked.map((o) => [o.id, { kind: "clear", certain: [], possible: [] }]));
  for (const o of affected) {
    const mine = own.get(o.id)!;
    const valid = (decisions.get(o.id) ?? []).filter((d) => opts.replacing || d.rule === decisionRule(mine.made));
    const settled = new Set([...mine.numbers, ...valid.map((d) => d.value)]);
    const left = (numbers: Set<string>) => [...numbers].filter((n) => !settled.has(n)).sort();
    const certain = left(found.get(o.id)!.certain);
    const possible = left(found.get(o.id)!.possible).filter((n) => !certain.includes(n));
    const lookedByOwner = valid.some(
      (d) => d.value === CABINET_CHECKED && Math.abs(now.getTime() - d.at.getTime()) <= CABINET_CHECKED_TTL_MS && (!mine.lostAt || d.at >= mine.lostAt),
    );
    const kind = certain.length > 0 ? "exists" : possible.length > 0 ? "possible" : covered(o) || lookedByOwner ? "clear" : "unavailable";
    out.set(o.id, { kind, certain, possible });
  }
  return out;
}

/** Те саме для одного замовлення. */
export async function externalWaybillCheck(
  db: DbOrTx,
  order: CheckedOrder,
  cabinet: CabinetEvidence,
  now: Date,
  opts: ExternalCheckOptions = {},
): Promise<ExternalWaybillCheck> {
  return (await externalWaybillChecks(db, [order], cabinet, now, opts)).get(order.id)!;
}

/**
 * Для сторінки замовлення й рішення власника (одна функція — тож власник вирішує рівно про те, що бачив): накладні поза
 * застосунком, що завадять наступній накладній або вже лежать поруч із накладною застосунку. Номер, зараз прив'язаний до
 * замовлення вручну, не показується: це і є накладна замовлення.
 */
export async function openExternalWaybills(db: DbOrTx, order: CheckedOrder, cabinet: CabinetEvidence, now: Date): Promise<ExternalWaybillCheck> {
  const [active] = await db
    .select({
      waybillNumber: shipments.waybillNumber,
      trackingNumber: shipments.trackingNumber,
      carrierShipmentId: shipments.carrierShipmentId,
      carrierReference: shipments.carrierReference,
    })
    .from(shipments)
    .where(and(eq(shipments.orderId, order.id), eq(shipments.status, "created")))
    .limit(1);
  // Накладна застосунку вже є — рішення потрібне для її заміни (переоформлення); немає — для наступної нової.
  const check = await externalWaybillCheck(db, order, cabinet, now, { replacing: Boolean(active) });
  if (!active || !isManualLink(active)) return check;
  const linked = new Set(normalizedNumbers(active.waybillNumber, active.trackingNumber));
  const certain = check.certain.filter((n) => !linked.has(n));
  const possible = check.possible.filter((n) => !linked.has(n));
  const kind = certain.length > 0 ? "exists" : possible.length > 0 ? "possible" : check.kind === "unavailable" ? "unavailable" : "clear";
  return { kind, certain, possible };
}

/** Номери для результатів, списків і бота: «••••1234», не більше трьох, решта — «+N». */
export function maskedNumbers(numbers: readonly string[]): string {
  const shown = numbers.slice(0, 3).map((n) => (n.length <= 4 ? "••••" : `••••${n.slice(-4)}`));
  return `${shown.join(", ")}${numbers.length > shown.length ? ` +${numbers.length - shown.length}` : ""}`;
}

/** Причина відмови створити накладну (BlockedReason); null — перешкод немає. */
export function externalBlock(check: ExternalWaybillCheck): {
  reason: "external_waybill_exists" | "possible_external_waybill" | "duplicate_check_unavailable";
  params?: Record<string, string>;
} | null {
  switch (check.kind) {
    case "clear":
      return null;
    case "exists":
      return { reason: "external_waybill_exists", params: { numbers: maskedNumbers(check.certain) } };
    case "possible":
      return { reason: "possible_external_waybill", params: { numbers: maskedNumbers(check.possible) } };
    case "unavailable":
      return { reason: "duplicate_check_unavailable" };
  }
}

/**
 * Ручна прив'язка: номер, який Shopify показує в ІНШОМУ замовленні, — помилка набору або чужа посилка. Номер, записаний за
 * цим самим замовленням, — навпаки, рекомендований вихід («прив'яжіть накладну до замовлення»).
 */
export async function assertNotAnotherOrdersWaybill(db: DbOrTx, orderId: string, waybillNumber: string): Promise<void> {
  const rows = await db
    .select({ orderId: orderExternalWaybills.orderId })
    .from(orderExternalWaybills)
    .where(inArray(orderExternalWaybills.numberNorm, normalizedNumbers(waybillNumber)));
  if (rows.length > 0 && !rows.some((r) => r.orderId === orderId)) throw new DomainError("waybill.linkedToOtherOrder", 409);
}

// ---------------------------------------------------------------------------------------------------------------
// Рішення власника
// ---------------------------------------------------------------------------------------------------------------

export type AcceptExternalResult =
  | { kind: "accepted"; count: number }
  /** Перешкоди вже немає (накладну видалено в кабінеті, кабінет знову читається або рішення вже записано) — нічого не змінено. */
  | { kind: "not_needed" };

/**
 * Рішення власника: створити ЩЕ ОДНУ накладну, хоча для замовлення вже є зроблена поза застосунком. Лише роль owner, із
 * причиною й рівно для тих номерів, які він бачив на сторінці (інші → ConflictError). numbers порожні — кабінет прочитати
 * не вдалося, і власник переглянув його сам (діє CABINET_CHECKED_TTL_MS). Діє на одну нову накладну; новий номер, що
 * з'явиться пізніше, блокує знову. Запис — order_changes (номер, причина); у журнал — лише вид і кількість. Нічого не створює.
 */
export async function acceptExternalWaybills(
  ctx: ServiceContext,
  orderId: string,
  input: { numbers: readonly string[]; reason: string },
): Promise<AcceptExternalResult> {
  requirePermission(ctx.actor, "waybills.manage");
  if (ctx.actor.role !== "owner") throw new DomainError("waybill.externalOwnerOnly", 403);
  const written = input.reason.trim().replace(/\s+/g, " ");
  if (written.length < EXTERNAL_REASON_MIN) throw new DomainError("waybill.externalReasonRequired", 400, { min: EXTERNAL_REASON_MIN });
  // Телефон чи пошту, вписані в причину, історія не зберігає (як і причина «Запаковано без повного комплекту»).
  const reason = String(redact(written)).slice(0, MAX_OVERRIDE_REASON_LENGTH);
  const shown = [...new Set(input.numbers)].sort();
  const cabinet = shown.length === 0 ? await cabinetForCreation(ctx, orderId, ctx.carriers.getDefault()) : await savedCabinet(ctx);
  return ctx.db.transaction(async (tx): Promise<AcceptExternalResult> => {
    const order = await loadOrderRow(tx, orderId, { forUpdate: true });
    if (isShipped(order.status) || order.status === "cancelled") throw new DomainError("order.notEditable", 409, { status: order.status });
    const check = await openExternalWaybills(tx, order, cabinet, ctx.now());
    const current = [...check.certain, ...check.possible].sort();
    if (current.length === 0 && check.kind !== "unavailable") return { kind: "not_needed" };
    if (current.join() !== shown.join()) throw new ConflictError();
    const values = shown.length > 0 ? shown : [CABINET_CHECKED];
    const { made } = (await loadOwnWaybills(tx, [order.id])).get(order.id)!;
    await tx.insert(orderChanges).values(
      values.map((value) => ({
        orderId: order.id,
        field: EXTERNAL_DECISION_FIELD,
        newValue: value,
        source: "manual" as const,
        ruleId: decisionRule(made),
        reason,
        actorId: ctx.actor.id,
        createdAt: ctx.now(),
      })),
    );
    await writeAudit(tx, ctx.actor, "waybill.external_accepted", { type: "order", id: order.id }, { kind: check.kind, count: shown.length });
    return { kind: "accepted", count: shown.length };
  });
}
