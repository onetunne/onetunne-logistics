/**
 * Етап 6, WP8 (тести): журнал еталонної моделі (tests/stage6/reference/model RefJournal) → таблиці застосунку
 * (orders, order_line_items, order_finance зі складниками, finance_entries, order_finance_forecasts, fx_rates) — щоб
 * агрегатор аналітики WP8 рахував ТІ САМІ сирі факти, що й незалежна модель (I5). syncOrderFinance тут НЕ працює
 * (замовлення без фактів Shopify / складу, синхронізація не викликається), тож стан фінансів задає сам журнал — як
 * описано в model/index.ts (відображення finance_entries → RefEntry, order_finance → RefOrderMeta, прогнози → RefForecast).
 * Усі дані вигадані; персональних даних немає.
 */
import { randomUUID } from "node:crypto";
import type { Db } from "~/db/client.server";
import { financeEntries, orderFinance, orderFinanceForecasts, orderLineItems, orders } from "~/db/schema";
import { businessDayStart } from "~/modules/warehouse/dates";
import type { RefEntry, RefJournal, RefOrderMeta } from "../reference/model";
import { insertProduct } from "../../stage5/helpers";

export interface FixtureLine {
  orderId: string;
  lineId: string;
  productId: string;
  model?: string | null;
  color?: string | null;
  cogsSettled: boolean;
  requiresShipping?: boolean | null;
}

export interface JournalIds {
  /** Ідентифікатор моделі → uuid замовлення застосунку. */
  orders: Map<string, string>;
  lines: Map<string, string>;
  /** productId моделі → uuid варіанта. */
  variants: Map<string, string>;
  products: Map<string, string>;
}

let seq = 0;
const kyivNoon = (date: string) => new Date(businessDayStart(date).getTime() + 12 * 3600_000);

function componentsOf(m: RefOrderMeta, forecastComponents: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m.components ?? {})) {
    if (!v) continue;
    const missing = (m.missing ?? []).includes(k as never);
    const hasForecast = !missing && (v.state === "forecast" || ((v.state === "partial" || v.state === "missing") && forecastComponents.has(k)));
    out[k] = {
      state: v.state,
      reason: v.state === "missing" || v.state === "partial" ? (k === "revenue" ? "awaiting_shopify" : "no_cost") : null,
      basis: (v as { basis?: string | null }).basis ?? null,
      hasForecast,
      actual: [],
      required: true,
    };
  }
  return out;
}

/** Записує журнал моделі в базу застосунку. Повертає відповідність ідентифікаторів. */
export async function insertJournal(
  db: Db,
  j: RefJournal,
  opts: { lines?: readonly FixtureLine[]; currencyOf?: (orderId: string) => string; placedOn?: (orderId: string) => string; needsReview?: ReadonlySet<string> } = {},
): Promise<JournalIds> {
  const ids: JournalIds = { orders: new Map(), lines: new Map(), variants: new Map(), products: new Map() };
  const forecastComps = new Map<string, Set<string>>();
  for (const f of j.forecasts) forecastComps.set(f.orderId, new Set([...(forecastComps.get(f.orderId) ?? []), f.component]));
  const productIds = new Set<string>([...(opts.lines ?? []).map((l) => l.productId), ...j.entries.map((e) => e.productId).filter((p): p is string => Boolean(p))]);
  const lineInfo = new Map((opts.lines ?? []).map((l) => [l.productId, l]));
  for (const p of [...productIds].sort()) {
    seq += 1;
    const l = lineInfo.get(p);
    const { productId, variantIds } = await insertProduct(db, `Analytics ${p} ${seq}`, [{ sku: `AN-${p}-${process.pid}-${seq}`, model: l?.model ?? undefined, color: l?.color ?? undefined }]);
    ids.variants.set(p, variantIds[0]!);
    ids.products.set(p, productId);
  }
  for (const m of j.orders) {
    seq += 1;
    const recognized = m.state === "final" || m.state === "preliminary" || m.state === "incomplete";
    const placed = opts.placedOn?.(m.orderId) ?? m.recognizedOn ?? "2026-11-01";
    const [o] = await db
      .insert(orders)
      .values({
        source: "demo",
        orderNumber: `#AN${process.pid}-${seq}`,
        status: recognized ? "delivered" : m.state === "closed_unrecognized" ? "cancelled" : "paid",
        financialStatus: "paid",
        currency: opts.currencyOf?.(m.orderId) ?? "UAH",
        subtotal: "0.00",
        total: "0.00",
        placedAt: new Date(businessDayStart(placed).getTime() + 10 * 3600_000),
        shipCountryCode: m.country && m.country !== "??" ? m.country : null,
      })
      .returning({ id: orders.id });
    ids.orders.set(m.orderId, o!.id);
    await db.insert(orderFinance).values({
      orderId: o!.id,
      state: recognized ? "recognized" : (m.state as "open" | "closed_unrecognized" | "excluded"),
      recognizedOn: m.recognizedOn,
      recognizedAt: m.recognizedOn ? kyivNoon(m.recognizedOn) : null,
      recognitionBasis: m.recognizedOn ? "handover" : null,
      profitState: recognized ? (m.state as "final" | "preliminary" | "incomplete") : "n/a",
      components: componentsOf(m, forecastComps.get(m.orderId) ?? new Set()),
      needsReview: opts.needsReview?.has(m.orderId) ?? false,
    });
  }
  let pos = 0;
  for (const l of opts.lines ?? []) {
    const orderId = ids.orders.get(l.orderId);
    if (!orderId) throw new Error(`fixture: unknown order ${l.orderId}`);
    const [li] = await db
      .insert(orderLineItems)
      .values({
        orderId,
        variantId: ids.variants.get(l.productId)!,
        title: l.productId,
        quantity: 1,
        unitPrice: "1.00",
        currency: "UAH",
        position: pos++,
        requiresShipping: l.requiresShipping ?? null,
      })
      .returning({ id: orderLineItems.id });
    ids.lines.set(l.lineId, li!.id);
  }
  const entryIds = new Map<string, string>();
  const ordered = [...j.entries].sort((a, b) => (a.reversesKey === null ? 0 : 1) - (b.reversesKey === null ? 0 : 1));
  for (const e of ordered) await insertEntry(db, e, ids, entryIds);
  for (const f of j.forecasts) {
    const orderId = ids.orders.get(f.orderId);
    if (!orderId) throw new Error(`fixture: forecast of unknown order ${f.orderId}`);
    await db.insert(orderFinanceForecasts).values({ orderId, component: f.component, currency: f.currency, amount: f.amount, basis: f.basis });
  }
  return ids;
}

async function insertEntry(db: Db, e: RefEntry, ids: JournalIds, entryIds: Map<string, string>): Promise<void> {
  const id = randomUUID();
  entryIds.set(e.key, id);
  const orderId = e.orderId ? ids.orders.get(e.orderId) : null;
  if (e.orderId && !orderId) throw new Error(`fixture: entry of unknown order ${e.orderId}`);
  const lineId = e.lineId ? (ids.lines.get(e.lineId) ?? null) : null;
  const variantId = e.productId ? (ids.variants.get(e.productId) ?? null) : null;
  const details: Record<string, string | number | boolean | null> = {};
  if (e.details?.lineType) details.lineType = String(e.details.lineType);
  await db.insert(financeEntries).values({
    id,
    idempotencyKey: `an:${e.key}:${id.slice(0, 8)}`,
    category: e.category,
    recognizedOn: e.recognizedOn,
    originalOn: e.originalOn,
    fxOn: e.fxOn,
    isLate: e.isLate,
    isLateCompletion: e.isLateCompletion,
    amount: e.amount,
    currency: e.currency,
    orderId: orderId ?? null,
    orderLineItemId: lineId,
    variantId,
    sourceType: "demo",
    sourceId: e.key,
    reversesEntryId: e.reversesKey ? (entryIds.get(e.reversesKey) ?? null) : null,
    details,
    postedBy: "test",
  });
}
