/**
 * Етап 6, WP6: спільне для тестів витрат і місяців (PGlite; TEST_DATABASE_URL — справжній PostgreSQL). Вигадані
 * замовлення без персональних даних; курси — демо-рядки fx_rates (у демо автоматичне джерело — demo).
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db, Tx } from "~/db/client.server";
import {
  financeEntries,
  financePeriods,
  fxRates,
  orderFinance,
  orderFinanceForecasts,
  orders,
  orderShopifyFinance,
  orderTransactionFees,
  orderTransactions,
  shipments,
} from "~/db/schema";
import { SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { saveFeeRule } from "~/modules/expenses/fee-rules.server";
import { syncOrderFinance } from "~/modules/order-finance/sync.server";
import { convertMinor, decimalToScaled, fromMinor, RATE_SCALE, toMinor } from "~/lib/decimal";
import { businessDayStart } from "~/modules/warehouse/dates";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";

export { OWNER };

export async function openEnv(): Promise<TestEnv> {
  return createTestEnv({ seed: false });
}

/** Контекст із фіксованим «зараз» (Київ) і режимом. */
export function ctxAt(env: TestEnv, now: string, actor: Actor = OWNER, mode: "demo" | "production" = "demo"): ServiceContext {
  return { ...env.ctx(actor), mode, now: () => new Date(now) };
}

let seq = 0;

export interface OrderSpec {
  /** Дата оформлення (Київ), напр. 2026-11-05. */
  placedOn: string;
  currency?: string;
  total?: string;
  gateway?: string;
  carrier?: string;
  /** Стан фінансів замовлення (немає — рядка order_finance немає). */
  state?: "open" | "recognized" | "closed_unrecognized" | "excluded";
  recognizedOn?: string;
  profitState?: "final" | "preliminary" | "incomplete" | "n/a";
  needsReview?: boolean;
  shopifyTest?: boolean;
  forecasts?: Array<{ component: "fees" | "shipping_cost" | "packaging" | "revenue"; amount: string; currency?: string }>;
}

/**
 * Вигадане замовлення з ВРУЧНУ вставленими order_finance і прогнозами (вагами) — лише для модульних перевірок
 * арифметики WP6, що читають ваги одразу (до першої синхронізації WP4). Справжній WP4 (syncOrderFinance — його
 * викликають сервіси витрат для кожного замовлення суми, X1) перераховує ці рядки з фактів: вставлений прогноз без
 * правила комісії / фактів зникає. Тести, де WP4 встигає синхронізувати замовлення, — `realOrder` (нижче).
 * Прогноз КОМІСІЙ (`fees`) вагою суми шлюзу НЕ є (огляд CI2: вага — прогноз правила виду на непокриті оплати шлюзу,
 * fee-coverage.ts) — для ваг комісій лише `realOrder` + `ensureFeeRule`; упаковка — ваги з цих рядків. Ваги ДОСТАВКИ
 * (виправлення після раунду 3, правило 3) — прогнози неоплачених накладних перевізника суми (знімок визнаного / поточний
 * ланцюжок відкритого: розрахунок перевізника, таблиця власника), а НЕ ці рядки — для них `createShipOrder`
 * (tests/stage6/import/helpers.ts) з оцінкою перевізника.
 */
export async function insertOrder(db: Db, spec: OrderSpec): Promise<string> {
  seq += 1;
  const currency = spec.currency ?? "EUR";
  const placedAt = new Date(businessDayStart(spec.placedOn).getTime() + 10 * 3600_000);
  const [o] = await db
    .insert(orders)
    .values({
      source: "demo",
      orderNumber: `#EX${process.pid}${seq}`,
      status: spec.state === "recognized" ? "delivered" : "paid",
      financialStatus: "paid",
      currency,
      subtotal: spec.total ?? "100.00",
      total: spec.total ?? "100.00",
      placedAt,
      shopifyTest: spec.shopifyTest ?? false,
    })
    .returning({ id: orders.id });
  const id = o!.id;
  if (spec.gateway) await db.insert(orderShopifyFinance).values({ orderId: id, paymentGatewayNames: [spec.gateway] });
  if (spec.carrier) {
    await db.insert(shipments).values({
      orderId: id,
      carrierCode: spec.carrier,
      mode: "test",
      status: "created",
      carrierReference: `ref-${randomUUID()}`,
      createdBy: "test",
    });
  }
  if (spec.state || spec.forecasts?.length) {
    const recognized = spec.state === "recognized";
    await db.insert(orderFinance).values({
      orderId: id,
      state: spec.state ?? "open",
      recognizedOn: recognized ? (spec.recognizedOn ?? spec.placedOn) : null,
      recognizedAt: recognized ? new Date(businessDayStart(spec.recognizedOn ?? spec.placedOn).getTime() + 12 * 3600_000) : null,
      recognitionBasis: recognized ? "handover" : null,
      profitState: spec.profitState ?? (recognized ? "preliminary" : "n/a"),
      needsReview: spec.needsReview ?? false,
    });
  }
  for (const f of spec.forecasts ?? []) {
    await db.insert(orderFinanceForecasts).values({ orderId: id, component: f.component, currency: f.currency ?? currency, amount: f.amount, basis: "fee_rule" });
  }
  return id;
}

/** Визнати замовлення (як зробив би WP4): стан recognized з датою. */
export async function recognize(db: Db, orderId: string, on: string, at?: Date): Promise<void> {
  await db
    .insert(orderFinance)
    .values({ orderId, state: "recognized", recognizedOn: on, recognizedAt: at ?? new Date(businessDayStart(on).getTime() + 12 * 3600_000), recognitionBasis: "handover", profitState: "preliminary" })
    .onConflictDoUpdate({
      target: orderFinance.orderId,
      set: { state: "recognized", recognizedOn: on, recognizedAt: at ?? new Date(businessDayStart(on).getTime() + 12 * 3600_000), recognitionBasis: "handover" },
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Справжні потоки (CI2): стан фінансів замовлення робить СПРАВЖНІЙ WP4 з фактів — як у робочому режимі
// ---------------------------------------------------------------------------------------------------------------

/** Відсоток правила шлюзу для `realOrder`: прогноз комісії = 1 % суми оплати (оплата = прогноз × 100). */
export const REAL_FEE_PERCENT = "1";

/**
 * Правило комісії шлюзу (1 % оплати, з 01.01.2026) через сервіс власника saveFeeRule — так, як його вводить власник.
 * Повтор із тими самими даними — без змін (duplicate).
 */
export async function ensureFeeRule(env: TestEnv, gateway: string, opts: { percent?: string; appliesFrom?: string; kind?: "payment" | "platform"; noFees?: boolean } = {}): Promise<void> {
  await saveFeeRule(ctxAt(env, "2026-01-15T10:00:00Z"), {
    gateway,
    kind: opts.kind ?? "payment",
    percent: opts.noFees ? "0" : (opts.percent ?? REAL_FEE_PERCENT),
    noFees: opts.noFees ?? false,
    appliesFrom: opts.appliesFrom ?? "2026-01-01",
  });
}

export interface RealPayment {
  gateway: string;
  /** Сума оплати (валюта замовлення). */
  amount: string;
  /** Рядок комісії Shopify цієї оплати (TransactionFee, WP3) — комісія відома. */
  fee?: string;
  kind?: "SALE" | "CAPTURE" | "AUTHORIZATION";
  /** Індекс батьківської оплати в списку (CAPTURE → AUTHORIZATION, parent_transaction_id = gid батьківської). */
  parent?: number;
}

export interface RealOrderSpec {
  /** Дата оформлення (Київ). */
  placedOn: string;
  currency?: string;
  total?: string;
  /** Шлюз (paymentGatewayNames фактів Shopify). */
  gateway?: string;
  carrier?: string;
  /**
   * Стан — з ДОКАЗІВ, які бачить WP4 (recognition.ts): recognized — передане відправлення (`handed_over_at` = дата
   * визнання, полудень Києва), open — оплачене, ще не відвантажене; closed_unrecognized — скасоване до відвантаження.
   */
  state?: "open" | "recognized" | "closed_unrecognized";
  recognizedOn?: string;
  shopifyTest?: boolean;
  /**
   * Прогноз комісії шлюзу (десятковий рядок, валюта замовлення) — робить справжнє правило шлюзу (ensureFeeRule, 1 %):
   * оплата SUCCESS SALE шлюзу на суму прогноз × 100.
   */
  feeForecast?: string;
  /** Рядок комісії Shopify на цій оплаті (комісія відома — «уже фактична», після визнання — запис fee:). */
  shopifyFee?: string;
  /** Додаткові оплати (розділена оплата: Shopify Payments з комісією + PayPal без рядків). */
  payments?: RealPayment[];
  /**
   * WP3 прочитав комісії повністю (snapshot.status.fees = complete, як після справжнього читання OtOrderFinance):
   * відома частина Shopify Payments — «Факт», а не «очікуємо Shopify». Типово — не читалося (not_read).
   */
  feesRead?: boolean;
}

/** Полудень Києва дати. */
const kyivNoon = (date: string) => new Date(businessDayStart(date).getTime() + 12 * 3600_000);

/** Синхронізація фінансів замовлення справжнім WP4 (як хуки етапів 2–5) — у транзакції викликача або власній. */
export async function syncReal(db: Db, orderId: string, opts: { tx?: Tx; now?: Date } = {}): Promise<void> {
  const run = (tx: Tx) => syncOrderFinance(tx, SYSTEM_ACTOR, orderId, opts.now ? { now: opts.now } : undefined);
  if (opts.tx) await run(opts.tx);
  else await db.transaction(run);
}

/**
 * Вигадане замовлення з фактами (як їх записали б етапи 2–5 і WP3) — order_finance і прогнози робить СПРАВЖНІЙ
 * syncOrderFinance (WP4), а не тест. `opts.tx` — у транзакції викликача (паралельні сценарії PostgreSQL).
 */
export async function realOrder(db: Db, spec: RealOrderSpec, opts: { tx?: Tx; now?: Date } = {}): Promise<string> {
  seq += 1;
  const w = opts.tx ?? db;
  const currency = spec.currency ?? "EUR";
  const placedAt = new Date(businessDayStart(spec.placedOn).getTime() + 10 * 3600_000);
  const status = spec.state === "recognized" ? "delivered" : spec.state === "closed_unrecognized" ? "cancelled" : "paid";
  const [o] = await w
    .insert(orders)
    .values({
      source: "shopify",
      orderNumber: `#RX${process.pid}${seq}`,
      status,
      financialStatus: "paid",
      currency,
      subtotal: spec.total ?? "100.00",
      total: spec.total ?? "100.00",
      placedAt,
      shopifyTest: spec.shopifyTest ?? false,
    })
    .returning({ id: orders.id });
  const id = o!.id;
  const payments: RealPayment[] = [];
  if (spec.feeForecast !== undefined) {
    if (!spec.gateway) throw new Error("realOrder: feeForecast needs a gateway");
    payments.push({ gateway: spec.gateway, amount: fromMinor(toMinor(spec.feeForecast) * 100n), fee: spec.shopifyFee });
  } else if (spec.shopifyFee !== undefined) {
    if (!spec.gateway) throw new Error("realOrder: shopifyFee needs a gateway");
    payments.push({ gateway: spec.gateway, amount: spec.total ?? "100.00", fee: spec.shopifyFee });
  }
  payments.push(...(spec.payments ?? []));
  const names = [...new Set([...(spec.gateway ? [spec.gateway] : []), ...payments.map((p) => p.gateway)])];
  if (names.length > 0 || spec.feesRead) {
    await w.insert(orderShopifyFinance).values({
      orderId: id,
      paymentGatewayNames: names,
      shopCurrency: currency,
      ...(spec.feesRead ? { snapshot: { version: 1, status: { transactions: "complete", fees: "complete" } } } : {}),
    });
  }
  const gids: string[] = [];
  for (const p of payments) {
    const gid = `gid://shopify/OrderTransaction/${randomUUID()}`;
    const parentGid = p.parent !== undefined ? gids[p.parent] : undefined;
    if (p.parent !== undefined && !parentGid) throw new Error("realOrder: parent payment must come first");
    gids.push(gid);
    const [t] = await w
      .insert(orderTransactions)
      .values({
        orderId: id,
        shopifyTransactionId: gid,
        parentTransactionId: parentGid ?? null,
        kind: p.kind ?? "SALE",
        status: "SUCCESS",
        gateway: p.gateway,
        amount: p.amount,
        currency,
        processedAt: placedAt,
      })
      .returning({ id: orderTransactions.id });
    if (p.fee !== undefined) {
      await w.insert(orderTransactionFees).values({ transactionId: t!.id, orderId: id, shopifyFeeId: `gid://shopify/TransactionFee/${randomUUID()}`, amount: p.fee, currency, type: "payment" });
    }
  }
  if (spec.carrier || spec.state === "recognized") {
    await w.insert(shipments).values({
      orderId: id,
      carrierCode: spec.carrier ?? "test",
      mode: "test",
      status: "created",
      carrierReference: `ref-${randomUUID()}`,
      handedOverAt: spec.state === "recognized" ? kyivNoon(spec.recognizedOn ?? spec.placedOn) : null,
      createdBy: "test",
    });
  }
  await syncReal(db, id, opts);
  if (spec.feeForecast !== undefined && spec.shopifyFee === undefined && !spec.payments?.length && spec.state !== "closed_unrecognized" && !spec.shopifyTest) {
    // Захист фікстури: прогноз зробив WP4 (правило шлюзу), а не тест.
    const rows = await w.select().from(orderFinanceForecasts).where(and(eq(orderFinanceForecasts.orderId, id), eq(orderFinanceForecasts.component, "fees")));
    const got = rows.map((r) => `${r.amount} ${r.currency.trim()}`);
    const want = toMinor(spec.feeForecast) === 0n ? [] : [`${fromMinor(-toMinor(spec.feeForecast))} ${currency}`];
    if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`realOrder: WP4 fee forecast ${JSON.stringify(got)} ≠ ${JSON.stringify(want)} (ensureFeeRule for ${spec.gateway}?)`);
  }
  return id;
}

/**
 * Визнання справжнім доказом: відправлення передано (полудень Києва дати), статус «Доставлено», синхронізація WP4
 * (`sync: false` — лише факти; синхронізацію запускає тест, напр. паралельно).
 */
export async function recognizeReal(db: Db, orderId: string, on: string, opts: { tx?: Tx; now?: Date; sync?: boolean } = {}): Promise<void> {
  const w = opts.tx ?? db;
  const [s] = await w.select({ id: shipments.id }).from(shipments).where(eq(shipments.orderId, orderId)).limit(1);
  if (s) await w.update(shipments).set({ handedOverAt: kyivNoon(on) }).where(eq(shipments.id, s.id));
  else
    await w.insert(shipments).values({ orderId, carrierCode: "test", mode: "test", status: "created", carrierReference: `ref-${randomUUID()}`, handedOverAt: kyivNoon(on), createdBy: "test" });
  await w.update(orders).set({ status: "delivered" }).where(eq(orders.id, orderId));
  if (opts.sync !== false) await syncReal(db, orderId, opts);
}

/** Демо-курс (гривень за 1 одиницю). */
export async function rate(db: Db, currency: string, date: string, value: string): Promise<void> {
  await db
    .insert(fxRates)
    .values({ source: "demo", currency, quoteCurrency: "UAH", effectiveDate: date, rate: value, units: 1, ratePerUnit: value })
    .onConflictDoNothing();
}

export async function closeMonthRow(db: Db, month: string): Promise<void> {
  await db
    .insert(financePeriods)
    .values({ month, status: "closed", closedAt: new Date(), closedBy: "test" })
    .onConflictDoUpdate({ target: [financePeriods.storeId, financePeriods.month], set: { status: "closed" } });
}

const rev = alias(financeEntries, "t_rev");

/** Записи витрати (усі, у порядку проведення). */
export function entriesOf(db: Db, expenseId: string) {
  return db
    .select()
    .from(financeEntries)
    .where(and(eq(financeEntries.sourceId, expenseId), inArray(financeEntries.sourceType, ["expense", "allocation"])))
    .orderBy(asc(financeEntries.seq));
}

/** Діючі записи (не сторно й не сторновані). */
export function activeEntriesOf(db: Db, expenseId: string) {
  return db
    .select()
    .from(financeEntries)
    .where(
      and(
        eq(financeEntries.sourceId, expenseId),
        inArray(financeEntries.sourceType, ["expense", "allocation"]),
        isNull(financeEntries.reversesEntryId),
        notExists(db.select({ one: sql`1` }).from(rev).where(eq(rev.reversesEntryId, financeEntries.id))),
      ),
    )
    .orderBy(asc(financeEntries.seq));
}

/** Σ записів (соті частки, однієї валюти). */
export function sumMinor(rows: ReadonlyArray<{ amount: string }>): bigint {
  return rows.reduce((a, r) => a + toMinor(r.amount), 0n);
}

/** Σ записів у UAH: кожен запис — за курсом свого fx_on (одне округлення на запис). */
export function sumUah(rows: ReadonlyArray<{ amount: string; currency: string; fxOn: string }>, rates: Readonly<Record<string, Readonly<Record<string, string>>>>): string {
  let total = 0n;
  for (const r of rows) {
    const c = r.currency.trim();
    const p = c === "UAH" ? 10n ** BigInt(RATE_SCALE) : decimalToScaled(rates[c]![r.fxOn]!, RATE_SCALE)!;
    total += convertMinor(toMinor(r.amount), p, 10n ** BigInt(RATE_SCALE), 2);
  }
  return fromMinor(total);
}

export const op = () => randomUUID();
