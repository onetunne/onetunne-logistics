/**
 * Етап 6, WP5: рахунки перевізника після імпорту (docs/stage6-design.md §7.3, §7.5, §18.2 «finance/shipping/invoices/:id»)
 * — СЕРВІСИ ВЛАСНИКА: перелік і картка (finance.view), ручне зіставлення / «Прийняти як витрату замовлення»,
 * «Позначити як не нашу витрату» / «Позначити дублем», рішення розбіжностей, анулювання (finance.manage). Кожна дія —
 * одна транзакція під FINANCE_IMPORT_LOCK номера документа, CAS за `match_version` рядка / `version` документа,
 * FINO усіх зачеплених замовлень одним набором ДО синхронізації, записи `inv:` — WP4 (syncOrderFinanceMany),
 * нерозподілені — сторно / проведення тут (posting.server.ts), історія змін і журнал дій без сум.
 */
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { Tx } from "~/db/client.server";
import {
  carrierInvoiceLines,
  carrierInvoices,
  financeChangeLog,
  financeDiscrepancies,
  financeExpenses,
  orderExternalWaybills,
  orders,
  shipments,
} from "~/db/schema";
import type { CarrierDocumentKind, DiscrepancyCode, DiscrepancyResolution } from "~/domain/finance";
import { ConflictError, DomainError, NotFoundError } from "~/lib/errors";
import { businessDate } from "~/lib/periods";
import { writeAudit } from "~/modules/audit/audit.server";
import { voidExpense } from "~/modules/expenses/expenses.server";
import { requireFinance } from "~/modules/finance/core/access.server";
import { writeFinanceChange } from "~/modules/finance/core/change-log.server";
import { resolveDiscrepancy } from "~/modules/finance/core/discrepancies.server";
import { lockFinanceImport, lockFinanceOperation, lockFinanceOrders } from "~/modules/finance/core/locks.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { recordExternalWaybills } from "~/modules/finance/core/waybills.server";
import { normalizeWaybillNumber } from "~/modules/finance/core/waybills";
import { maskFreeTextNote } from "~/modules/privacy/notes";
import { syncOrderFinanceMany } from "~/modules/order-finance/sync.server";
import type { ServiceContext } from "~/server/types";
import { DISCREPANCY_ACTIONS, discrepancyActionsFor, type DiscrepancyAction } from "./discrepancy-actions";
import { autoResolveForInvoice } from "./import.server";
import { baseNumberNorm, choosePostingDoc } from "./plan.server";
import { orderIdsOfInvoices, postDocumentPeriodEntries, unpostDocumentPeriodEntries } from "./posting.server";

type Ctx = Pick<ServiceContext, "db" | "actor" | "mode" | "now">;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON_MAX = 300;

// ---------------------------------------------------------------------------------------------------------------
// Читання (finance.view)
// ---------------------------------------------------------------------------------------------------------------

export interface InvoiceListItem {
  id: string;
  carrierCode: string;
  documentKind: CarrierDocumentKind;
  invoiceNumber: string;
  invoiceDate: string | null;
  version: number;
  status: string;
  posting: boolean;
  rowCount: number;
  matchedCount: number;
  openDiscrepancies: number;
  totalsByCurrency: Record<string, string>;
  controlTotal: string | null;
  currency: string | null;
  importedAt: Date;
}

export async function listCarrierInvoices(ctx: Pick<ServiceContext, "db" | "actor">, filter: { status?: "active" | "all"; limit?: number } = {}): Promise<InvoiceListItem[]> {
  requireFinance(ctx, "view");
  const conds = [eq(carrierInvoices.storeId, DEFAULT_STORE_ID)];
  if (filter.status !== "all") conds.push(eq(carrierInvoices.status, "active"));
  const rows = await ctx.db
    .select({
      id: carrierInvoices.id,
      carrierCode: carrierInvoices.carrierCode,
      documentKind: carrierInvoices.documentKind,
      invoiceNumber: carrierInvoices.invoiceNumber,
      invoiceDate: carrierInvoices.invoiceDate,
      version: carrierInvoices.version,
      status: carrierInvoices.status,
      posting: carrierInvoices.posting,
      rowCount: carrierInvoices.rowCount,
      matchedCount: carrierInvoices.matchedCount,
      totals: carrierInvoices.totals,
      controlTotal: carrierInvoices.controlTotal,
      currency: carrierInvoices.currency,
      importedAt: carrierInvoices.importedAt,
      open: sql<number>`(select count(*)::int from ${financeDiscrepancies} fd where fd.status = 'open' and fd.details ->> 'invoiceId' = ${carrierInvoices.id}::text)`,
    })
    .from(carrierInvoices)
    .where(and(...conds))
    .orderBy(desc(carrierInvoices.importedAt), asc(carrierInvoices.id))
    .limit(Math.min(Math.max(filter.limit ?? 50, 1), 500));
  return rows.map((r) => ({
    ...r,
    documentKind: r.documentKind as CarrierDocumentKind,
    currency: r.currency?.trim() ?? null,
    openDiscrepancies: Number(r.open ?? 0),
    totalsByCurrency: ((r.totals as { byCurrency?: Record<string, string> }).byCurrency ?? {}) as Record<string, string>,
  }));
}

export interface InvoiceLineView {
  id: string;
  sheet: string;
  rowNumber: number;
  waybill: string | null;
  numberClass: string | null;
  lineKind: string;
  serviceName: string | null;
  chargeType: string;
  chargeDate: string | null;
  amount: string;
  amountExclVat: string | null;
  currency: string;
  billedWeightGrams: number | null;
  orderId: string | null;
  orderNumber: string | null;
  /** Замовлення знайденого скасованого відправлення («Прийняти як витрату замовлення»). */
  foundOrderNumber: string | null;
  matchStatus: string;
  matchVersion: number;
  code: string;
  flags: string[];
}

export interface InvoiceDiscrepancyView {
  id: string;
  type: DiscrepancyCode;
  status: string;
  severity: string;
  resolutionCode: string | null;
  invoiceLineId: string | null;
  orderId: string | null;
  orderNumber: string | null;
  amount: string | null;
  currency: string | null;
  rowNumber: number | null;
  version: number;
  createdAt: Date;
}

export interface InvoiceDetail {
  invoice: InvoiceListItem & {
    accountRef: string;
    fileKind: string;
    fileSize: number;
    encoding: string | null;
    delimiter: string | null;
    periodFrom: string | null;
    periodTo: string | null;
    voidReason: string | null;
    voidedAt: Date | null;
    replacesId: string | null;
    parentInvoiceId: string | null;
    noNumber: { count: number; byCurrency: Record<string, string> };
    fileTotals: Record<string, string>;
    controlMismatch: string | null;
  };
  replacedBy: { id: string; version: number } | null;
  related: Array<{ id: string; documentKind: CarrierDocumentKind; invoiceNumber: string; status: string; posting: boolean; version: number }>;
  lines: InvoiceLineView[];
  totalLines: InvoiceLineView[];
  discrepancies: InvoiceDiscrepancyView[];
  history: Array<{ id: string; entityType: string; action: string; createdAt: Date; actorRole: string; after: Record<string, unknown> | null; reason: string | null }>;
}

export async function getCarrierInvoice(ctx: Pick<ServiceContext, "db" | "actor">, invoiceId: string, filter: { q?: string; status?: string } = {}): Promise<InvoiceDetail> {
  requireFinance(ctx, "view");
  if (!UUID_RE.test(invoiceId)) throw new NotFoundError("carrier_invoice");
  const [doc] = await ctx.db.select().from(carrierInvoices).where(and(eq(carrierInvoices.id, invoiceId), eq(carrierInvoices.storeId, DEFAULT_STORE_ID)));
  if (!doc) throw new NotFoundError("carrier_invoice");
  const totals = doc.totals as { byCurrency?: Record<string, string>; noNumber?: { count?: number; byCurrency?: Record<string, string> }; fileTotals?: Record<string, string>; controlMismatch?: string | null };
  const lineRows = await ctx.db
    .select({ l: carrierInvoiceLines, orderNumber: orders.orderNumber })
    .from(carrierInvoiceLines)
    .leftJoin(orders, eq(orders.id, carrierInvoiceLines.orderId))
    .where(eq(carrierInvoiceLines.invoiceId, invoiceId))
    .orderBy(asc(carrierInvoiceLines.sheet), asc(carrierInvoiceLines.rowNumber));
  const cancelledShipmentIds = lineRows.filter((r) => !r.l.orderId && r.l.shipmentId).map((r) => r.l.shipmentId!);
  const found = cancelledShipmentIds.length
    ? await ctx.db.select({ id: shipments.id, orderNumber: orders.orderNumber }).from(shipments).innerJoin(orders, eq(orders.id, shipments.orderId)).where(inArray(shipments.id, cancelledShipmentIds))
    : [];
  const q = (filter.q ?? "").replace(/\s+/g, "").toUpperCase();
  const view = (r: (typeof lineRows)[number]): InvoiceLineView => ({
    id: r.l.id,
    sheet: r.l.sheet,
    rowNumber: r.l.rowNumber,
    waybill: r.l.waybillNorm ?? r.l.waybillRaw,
    numberClass: r.l.numberClass,
    lineKind: r.l.lineKind,
    serviceName: r.l.serviceName,
    chargeType: r.l.chargeType,
    chargeDate: r.l.chargeDate,
    amount: r.l.amount,
    amountExclVat: r.l.amountExclVat,
    currency: r.l.currency.trim(),
    billedWeightGrams: r.l.billedWeightGrams,
    orderId: r.l.orderId,
    orderNumber: r.orderNumber ?? null,
    foundOrderNumber: found.find((f) => f.id === r.l.shipmentId)?.orderNumber ?? null,
    matchStatus: r.l.matchStatus,
    matchVersion: r.l.matchVersion,
    code: r.l.matchStatus === "manual" ? "manual" : r.l.matchStatus === "ignored" ? "ignored" : (r.l.flags[0] ?? r.l.matchStatus),
    flags: r.l.flags,
  });
  const all = lineRows.map(view);
  const lines = all
    .filter((l) => l.lineKind !== "total")
    .filter((l) => !q || (l.waybill ?? "").toUpperCase().includes(q) || (l.orderNumber ?? "").toUpperCase().includes(q))
    .filter((l) => !filter.status || filter.status === "all" || l.code === filter.status || l.matchStatus === filter.status);
  const discRows = await ctx.db
    .select({ d: financeDiscrepancies, orderNumber: orders.orderNumber })
    .from(financeDiscrepancies)
    .leftJoin(orders, eq(orders.id, financeDiscrepancies.orderId))
    .where(and(eq(financeDiscrepancies.storeId, DEFAULT_STORE_ID), sql`${financeDiscrepancies.details} ->> 'invoiceId' = ${invoiceId}`))
    .orderBy(sql`case ${financeDiscrepancies.status} when 'open' then 0 else 1 end`, sql`case ${financeDiscrepancies.severity} when 'critical' then 0 else 1 end`, asc(financeDiscrepancies.createdAt), asc(financeDiscrepancies.id));
  const lineIds = all.map((l) => l.id);
  const history = await ctx.db
    .select()
    .from(financeChangeLog)
    .where(
      and(
        eq(financeChangeLog.storeId, DEFAULT_STORE_ID),
        or(
          and(eq(financeChangeLog.entityType, "carrier_invoice"), eq(financeChangeLog.entityId, invoiceId)),
          lineIds.length ? and(eq(financeChangeLog.entityType, "invoice_line_match"), inArray(financeChangeLog.entityId, lineIds)) : sql`false`,
        ),
      ),
    )
    .orderBy(desc(financeChangeLog.createdAt), desc(financeChangeLog.id))
    .limit(100);
  const [replacedBy] = await ctx.db.select({ id: carrierInvoices.id, version: carrierInvoices.version }).from(carrierInvoices).where(eq(carrierInvoices.replacesId, invoiceId));
  const related = await ctx.db
    .select({ id: carrierInvoices.id, documentKind: carrierInvoices.documentKind, invoiceNumber: carrierInvoices.invoiceNumber, status: carrierInvoices.status, posting: carrierInvoices.posting, version: carrierInvoices.version, norm: carrierInvoices.invoiceNumberNorm })
    .from(carrierInvoices)
    .where(and(eq(carrierInvoices.storeId, DEFAULT_STORE_ID), eq(carrierInvoices.carrierCode, doc.carrierCode), eq(carrierInvoices.accountRef, doc.accountRef), sql`${carrierInvoices.id} <> ${invoiceId}`))
    .orderBy(desc(carrierInvoices.importedAt));
  const base = baseNumberNorm(doc.invoiceNumberNorm);
  return {
    invoice: {
      id: doc.id,
      carrierCode: doc.carrierCode,
      documentKind: doc.documentKind as CarrierDocumentKind,
      invoiceNumber: doc.invoiceNumber,
      invoiceDate: doc.invoiceDate,
      version: doc.version,
      status: doc.status,
      posting: doc.posting,
      rowCount: doc.rowCount,
      matchedCount: doc.matchedCount,
      openDiscrepancies: discRows.filter((d) => d.d.status === "open").length,
      totalsByCurrency: totals.byCurrency ?? {},
      controlTotal: doc.controlTotal,
      currency: doc.currency?.trim() ?? null,
      importedAt: doc.importedAt,
      accountRef: doc.accountRef,
      fileKind: doc.fileKind,
      fileSize: doc.fileSize,
      encoding: doc.encoding,
      delimiter: doc.delimiter,
      periodFrom: doc.periodFrom,
      periodTo: doc.periodTo,
      voidReason: doc.voidReason,
      voidedAt: doc.voidedAt,
      replacesId: doc.replacesId,
      parentInvoiceId: doc.parentInvoiceId,
      noNumber: { count: totals.noNumber?.count ?? 0, byCurrency: totals.noNumber?.byCurrency ?? {} },
      fileTotals: totals.fileTotals ?? {},
      controlMismatch: totals.controlMismatch ?? null,
    },
    replacedBy: replacedBy ?? null,
    related: related.filter((r) => baseNumberNorm(r.norm) === base).map((r) => ({ id: r.id, documentKind: r.documentKind as CarrierDocumentKind, invoiceNumber: r.invoiceNumber, status: r.status, posting: r.posting, version: r.version })),
    lines,
    totalLines: all.filter((l) => l.lineKind === "total"),
    discrepancies: discRows.map(({ d, orderNumber }) => {
      const det = d.details as Record<string, unknown>;
      return {
        id: d.id,
        type: d.type as DiscrepancyCode,
        status: d.status,
        severity: d.severity,
        resolutionCode: d.resolutionCode,
        invoiceLineId: d.invoiceLineId,
        orderId: d.orderId,
        orderNumber: orderNumber ?? null,
        amount: typeof det.amount === "string" ? det.amount : null,
        currency: typeof det.currency === "string" ? det.currency : null,
        rowNumber: typeof det.rowNumber === "number" ? det.rowNumber : null,
        version: d.version,
        createdAt: d.createdAt,
      };
    }),
    history: history.map((h) => ({ id: String(h.id), entityType: h.entityType, action: h.action, createdAt: h.createdAt, actorRole: h.actorRole, after: (h.after as Record<string, unknown> | null) ?? null, reason: h.reason })),
  };
}

/** Відправлення й зовнішні номери замовлення — вибір накладної для ручного зіставлення (без грошей). */
export async function orderWaybillOptions(ctx: Pick<ServiceContext, "db" | "actor">, orderRef: string): Promise<{ orderId: string; orderNumber: string; waybills: Array<{ kind: "shipment" | "external"; id: string; number: string; status: string | null }> } | null> {
  requireFinance(ctx, "view");
  const order = await findOrder(ctx.db, orderRef);
  if (!order) return null;
  const ship = await ctx.db.select({ id: shipments.id, number: shipments.waybillNumber, status: shipments.status }).from(shipments).where(eq(shipments.orderId, order.id)).orderBy(asc(shipments.createdAt));
  const ext = await ctx.db.select({ id: orderExternalWaybills.id, number: orderExternalWaybills.numberNorm }).from(orderExternalWaybills).where(eq(orderExternalWaybills.orderId, order.id)).orderBy(asc(orderExternalWaybills.createdAt));
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    waybills: [
      ...ship.filter((s) => s.number).map((s) => ({ kind: "shipment" as const, id: s.id, number: s.number!, status: s.status })),
      ...ext.map((e) => ({ kind: "external" as const, id: e.id, number: e.number, status: null })),
    ],
  };
}

async function findOrder(db: ServiceContext["db"] | Tx, ref: string): Promise<{ id: string; orderNumber: string } | null> {
  const v = ref.trim();
  if (!v) return null;
  if (UUID_RE.test(v)) {
    const [o] = await db.select({ id: orders.id, orderNumber: orders.orderNumber }).from(orders).where(eq(orders.id, v));
    return o ?? null;
  }
  const n = v.startsWith("#") ? v : `#${v}`;
  const [o] = await db.select({ id: orders.id, orderNumber: orders.orderNumber }).from(orders).where(or(eq(orders.orderNumber, v), eq(orders.orderNumber, n)));
  return o ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Дії (finance.manage)
// ---------------------------------------------------------------------------------------------------------------

async function lockLineDoc(tx: Tx, lineId: string) {
  if (!UUID_RE.test(lineId)) throw new NotFoundError("carrier_invoice_line");
  const [head] = await tx
    .select({ invoiceId: carrierInvoiceLines.invoiceId, carrierCode: carrierInvoices.carrierCode, accountRef: carrierInvoices.accountRef, norm: carrierInvoices.invoiceNumberNorm })
    .from(carrierInvoiceLines)
    .innerJoin(carrierInvoices, eq(carrierInvoices.id, carrierInvoiceLines.invoiceId))
    .where(eq(carrierInvoiceLines.id, lineId));
  if (!head) throw new NotFoundError("carrier_invoice_line");
  await lockFinanceImport(tx, head.carrierCode, head.accountRef, baseNumberNorm(head.norm));
  const [line] = await tx.select().from(carrierInvoiceLines).where(eq(carrierInvoiceLines.id, lineId)).for("update");
  const [doc] = await tx.select().from(carrierInvoices).where(eq(carrierInvoices.id, head.invoiceId));
  if (!line || !doc) throw new NotFoundError("carrier_invoice_line");
  return { line, doc };
}

export interface MatchLineInput {
  lineId: string;
  /** Номер замовлення (#1001) або id. */
  order: string;
  /** Накладна замовлення: `shipment:<id>` | `external:<id>` | "" (за номером рядка / без накладної). */
  waybill?: string | null;
  expectedMatchVersion: number;
  reason?: string | null;
}

/**
 * Ручне зіставлення / «Прийняти як витрату замовлення» (§7.3): сторно нерозподіленого запису рядка + рядок замовлення
 * з `match_version + 1` (ключ WP4 `inv:<lineId>:m<n+1>`). Номер рядка, якого немає серед накладних замовлення,
 * записується як зовнішній номер замовлення (source manual) — тоді рядок належить накладній (одиниця обліку, §7.1).
 */
export async function matchInvoiceLine(ctx: Ctx, input: MatchLineInput): Promise<{ matchVersion: number; orderId: string }> {
  requireFinance(ctx, "manage");
  const now = ctx.now();
  return ctx.db.transaction(async (tx) => {
    const { line, doc } = await lockLineDoc(tx, input.lineId);
    if (line.matchVersion !== input.expectedMatchVersion) throw new ConflictError();
    if (doc.status !== "active") throw new DomainError("financeShipping.error.invoiceNotActive", 409);
    if (line.lineKind === "total") throw new DomainError("financeShipping.error.lineNotMatchable", 400);
    const order = await findOrder(tx, input.order);
    if (!order) throw new DomainError("financeShipping.error.orderNotFound", 404);
    // Порядок блокувань §17.8 / F10 (огляд S5, R4-14): FINO замовлень — ДО будь-якого запису (зокрема зовнішнього номера
    // нижче). Інакше вставка (замовлення, номер) до FINO взаємоблокується з фінансовою синхронізацією Shopify, що бере
    // FINO і вставляє той самий номер (40P01).
    const orderIds = [...new Set([order.id, ...(line.orderId ? [line.orderId] : [])])].sort();
    await lockFinanceOrders(tx, orderIds);
    let shipmentId: string | null = null;
    let externalWaybillId: string | null = null;
    const ref = (input.waybill ?? "").trim();
    if (ref.startsWith("shipment:")) {
      const [s] = await tx.select({ id: shipments.id }).from(shipments).where(and(eq(shipments.id, ref.slice(9)), eq(shipments.orderId, order.id)));
      if (!s) throw new DomainError("financeShipping.error.waybillNotOfOrder", 400);
      shipmentId = s.id;
    } else if (ref.startsWith("external:")) {
      const [e] = await tx.select({ id: orderExternalWaybills.id }).from(orderExternalWaybills).where(and(eq(orderExternalWaybills.id, ref.slice(9)), eq(orderExternalWaybills.orderId, order.id)));
      if (!e) throw new DomainError("financeShipping.error.waybillNotOfOrder", 400);
      externalWaybillId = e.id;
    } else if (line.waybillNorm) {
      // Номер рядка: відправлення застосунку цього замовлення (зокрема скасоване) або зовнішній номер.
      const normExpr = sql<string>`upper(regexp_replace(${shipments.waybillNumber}, '\\s', '', 'g'))`;
      const [s] = await tx.select({ id: shipments.id }).from(shipments).where(and(eq(shipments.orderId, order.id), eq(normExpr, line.waybillNorm)));
      if (s) shipmentId = s.id;
      else {
        const n = normalizeWaybillNumber(line.waybillNorm);
        if (n.ok) {
          await recordExternalWaybills(tx, ctx.actor, { orderId: order.id, source: "manual", numbers: [{ number: n.norm, carrierCode: doc.carrierCode }] });
          const [e] = await tx.select({ id: orderExternalWaybills.id }).from(orderExternalWaybills).where(and(eq(orderExternalWaybills.orderId, order.id), eq(orderExternalWaybills.numberNorm, n.norm)));
          externalWaybillId = e?.id ?? null;
        }
      }
    }
    // Сторно нерозподіленого запису рядка (якщо документ проводить і рядок був нерозподілений).
    await unpostDocumentPeriodEntries(tx, ctx.actor, doc.id, { now, reasonCode: "invoice_line_matched", lineIds: [line.id] });
    const nextVersion = line.matchVersion + 1;
    const updated = await tx
      .update(carrierInvoiceLines)
      .set({ orderId: order.id, shipmentId, externalWaybillId, matchStatus: "manual", matchVersion: nextVersion, flags: [...new Set([...line.flags, "manual"])] })
      .where(and(eq(carrierInvoiceLines.id, line.id), eq(carrierInvoiceLines.matchVersion, line.matchVersion)))
      .returning({ id: carrierInvoiceLines.id });
    if (updated.length === 0) throw new ConflictError();
    await syncOrderFinanceMany(tx, ctx.actor, orderIds, { now });
    // Розбіжності рядка про зіставлення — розв'язано власником.
    await resolveLineDiscrepancies(tx, ctx, line.id, ["unmatched_waybill", "ambiguous_match", "carrier_mismatch", "shipment_cancelled", "invalid_number", "unrecognized_number"], "matched", input.reason ?? null);
    await writeFinanceChange(tx, ctx.actor, {
      entityType: "invoice_line_match",
      entityId: line.id,
      action: "match",
      before: { invoiceLineId: line.id, orderId: line.orderId, shipmentId: line.shipmentId, externalWaybillId: line.externalWaybillId, matchStatus: line.matchStatus, matchVersion: line.matchVersion, chargeType: line.chargeType },
      after: { invoiceLineId: line.id, orderId: order.id, shipmentId, externalWaybillId, matchStatus: "manual", matchVersion: nextVersion, chargeType: line.chargeType },
      reason: input.reason ?? null,
    });
    await writeAudit(tx, ctx.actor, "finance.invoice_line_matched", { type: "carrier_invoice_line", id: line.id }, { invoiceId: doc.id, orderId: order.id });
    return { matchVersion: nextVersion, orderId: order.id };
  });
}

/** «Позначити як не нашу витрату» / «Позначити дублем» (§7.3, §7.5): рядок не проводиться, із причиною й сторно. */
export async function ignoreInvoiceLine(ctx: Ctx, input: { lineId: string; reason: string; expectedMatchVersion: number; resolution?: "not_ours" | "marked_duplicate" }): Promise<{ matchVersion: number }> {
  requireFinance(ctx, "manage");
  const reason = maskFreeTextNote(input.reason, REASON_MAX);
  if (!reason) throw new DomainError("financeShipping.error.reasonRequired", 400);
  const now = ctx.now();
  return ctx.db.transaction(async (tx) => {
    const { line, doc } = await lockLineDoc(tx, input.lineId);
    if (line.matchVersion !== input.expectedMatchVersion) throw new ConflictError();
    if (line.matchStatus === "ignored") return { matchVersion: line.matchVersion };
    const orderIds = line.orderId ? [line.orderId] : [];
    await lockFinanceOrders(tx, orderIds);
    await unpostDocumentPeriodEntries(tx, ctx.actor, doc.id, { now, reasonCode: "invoice_line_ignored", lineIds: [line.id] });
    const nextVersion = line.matchVersion + 1;
    const updated = await tx
      .update(carrierInvoiceLines)
      .set({ matchStatus: "ignored", orderId: null, matchVersion: nextVersion, flags: [...new Set([...line.flags, input.resolution ?? "not_ours"])] })
      .where(and(eq(carrierInvoiceLines.id, line.id), eq(carrierInvoiceLines.matchVersion, line.matchVersion)))
      .returning({ id: carrierInvoiceLines.id });
    if (updated.length === 0) throw new ConflictError();
    if (orderIds.length) await syncOrderFinanceMany(tx, ctx.actor, orderIds, { now });
    const resolution = input.resolution ?? "not_ours";
    await resolveLineDiscrepancies(tx, ctx, line.id, null, resolution, reason);
    await writeFinanceChange(tx, ctx.actor, {
      entityType: "invoice_line_match",
      entityId: line.id,
      action: "unmatch",
      before: { invoiceLineId: line.id, orderId: line.orderId, matchStatus: line.matchStatus, matchVersion: line.matchVersion, chargeType: line.chargeType },
      after: { invoiceLineId: line.id, orderId: null, matchStatus: "ignored", matchVersion: nextVersion, chargeType: line.chargeType },
      reason,
    });
    await writeAudit(tx, ctx.actor, "finance.invoice_line_ignored", { type: "carrier_invoice_line", id: line.id }, { invoiceId: doc.id });
    return { matchVersion: nextVersion };
  });
}

async function resolveLineDiscrepancies(tx: Tx, ctx: Pick<ServiceContext, "actor">, lineId: string, types: readonly DiscrepancyCode[] | null, resolution: DiscrepancyResolution, note: string | null): Promise<void> {
  const conds = [eq(financeDiscrepancies.invoiceLineId, lineId), eq(financeDiscrepancies.status, "open")];
  if (types) conds.push(inArray(financeDiscrepancies.type, [...types]));
  const rows = await tx.select({ id: financeDiscrepancies.id }).from(financeDiscrepancies).where(and(...conds));
  for (const r of rows) await resolveDiscrepancy({ db: tx, actor: ctx.actor } as Pick<ServiceContext, "db" | "actor">, { id: r.id, status: "resolved", resolutionCode: resolution, note });
}

/**
 * Дія над розбіжністю доставки (§7.5). Дозволено лише дію з таблиці `discrepancyActionsFor` (тип, стан, рядок документа);
 * інше → `financeShipping.error.actionInvalid`.
 */
export async function actOnInvoiceDiscrepancy(ctx: Ctx, input: { discrepancyId: string; action: DiscrepancyAction; note?: string | null; expectedVersion?: number }): Promise<{ done: true }> {
  requireFinance(ctx, "manage");
  if (!(DISCREPANCY_ACTIONS as readonly string[]).includes(input.action)) throw new DomainError("financeShipping.error.actionInvalid", 400);
  if (!UUID_RE.test(input.discrepancyId)) throw new NotFoundError("discrepancy");
  const [d] = await ctx.db.select().from(financeDiscrepancies).where(and(eq(financeDiscrepancies.id, input.discrepancyId), eq(financeDiscrepancies.storeId, DEFAULT_STORE_ID)));
  if (!d) throw new NotFoundError("discrepancy");
  if (input.expectedVersion !== undefined && input.expectedVersion !== d.version) throw new ConflictError();
  if (!discrepancyActionsFor(d.type, d.status, d.invoiceLineId !== null).includes(input.action)) throw new DomainError("financeShipping.error.actionInvalid", 400);
  const note = maskFreeTextNote(input.note ?? "", REASON_MAX) || null;
  const resolve = (code: DiscrepancyResolution) => resolveDiscrepancy(ctx, { id: d.id, status: "resolved", resolutionCode: code, note, expectedVersion: d.version });
  switch (input.action) {
    case "accept":
      await resolve("accepted");
      break;
    case "expense_without_order":
      await resolve("expense_without_order");
      break;
    case "credit_expected":
      await resolve("credit_expected");
      break;
    case "confirmed":
      await resolve("confirmed");
      break;
    case "kept_both":
      await resolve("kept_both");
      break;
    case "ignore":
      await resolveDiscrepancy(ctx, { id: d.id, status: "ignored", resolutionCode: "other", note, expectedVersion: d.version });
      break;
    case "reopen":
      await resolveDiscrepancy(ctx, { id: d.id, status: "open", resolutionCode: null, note, expectedVersion: d.version });
      break;
    case "marked_duplicate":
    case "not_ours": {
      if (!d.invoiceLineId) throw new DomainError("financeShipping.error.actionInvalid", 400);
      const [line] = await ctx.db.select({ v: carrierInvoiceLines.matchVersion }).from(carrierInvoiceLines).where(eq(carrierInvoiceLines.id, d.invoiceLineId));
      if (!line) throw new NotFoundError("carrier_invoice_line");
      await ignoreInvoiceLine(ctx, { lineId: d.invoiceLineId, reason: note ?? input.action, expectedMatchVersion: line.v, resolution: input.action });
      break;
    }
    case "accept_as_order_expense": {
      if (d.type !== "shipment_cancelled" || !d.invoiceLineId || !d.orderId) throw new DomainError("financeShipping.error.actionInvalid", 400);
      const [line] = await ctx.db.select({ v: carrierInvoiceLines.matchVersion, shipmentId: carrierInvoiceLines.shipmentId }).from(carrierInvoiceLines).where(eq(carrierInvoiceLines.id, d.invoiceLineId));
      if (!line) throw new NotFoundError("carrier_invoice_line");
      await matchInvoiceLine(ctx, { lineId: d.invoiceLineId, order: d.orderId, waybill: line.shipmentId ? `shipment:${line.shipmentId}` : null, expectedMatchVersion: line.v, reason: note });
      break;
    }
    case "replace_manual": {
      if (d.type !== "manual_cost_exists" || !d.orderId) throw new DomainError("financeShipping.error.actionInvalid", 400);
      await ctx.db.transaction(async (tx) => {
        const expenses = await tx
          .select({ id: financeExpenses.id })
          .from(financeExpenses)
          .where(and(eq(financeExpenses.orderId, d.orderId!), eq(financeExpenses.status, "active"), inArray(financeExpenses.category, ["shipping_cost", "duties_paid"])))
          .orderBy(asc(financeExpenses.id));
        const ids = expenses.map((r) => r.id);
        for (const id of ids) await lockFinanceOperation(tx, `expense|${id.toLowerCase()}`);
        await lockFinanceOrders(tx, [d.orderId!]);
        for (const id of ids) await voidExpense({ ...ctx, db: tx } as unknown as ServiceContext, { expenseId: id, reason: note || "Замінено рядком рахунку перевізника / Replaced by a carrier invoice line" });
        await resolveDiscrepancy({ db: tx, actor: ctx.actor } as Pick<ServiceContext, "db" | "actor">, { id: d.id, status: "resolved", resolutionCode: "replaced_manual", note });
      });
      break;
    }
  }
  return { done: true };
}

/** Анулювання документа (причина обов'язкова): сторно його записів, проведення номера переходить до іншого документа. */
export async function voidCarrierInvoice(ctx: Ctx, input: { invoiceId: string; reason: string; expectedVersion?: number }): Promise<{ voided: boolean; nextPostingId: string | null }> {
  requireFinance(ctx, "manage");
  const reason = maskFreeTextNote(input.reason, REASON_MAX);
  if (!reason) throw new DomainError("financeShipping.error.reasonRequired", 400);
  if (!UUID_RE.test(input.invoiceId)) throw new NotFoundError("carrier_invoice");
  const now = ctx.now();
  return ctx.db.transaction(async (tx) => {
    const [head] = await tx.select().from(carrierInvoices).where(eq(carrierInvoices.id, input.invoiceId));
    if (!head) throw new NotFoundError("carrier_invoice");
    await lockFinanceImport(tx, head.carrierCode, head.accountRef, baseNumberNorm(head.invoiceNumberNorm));
    const [doc] = await tx.select().from(carrierInvoices).where(eq(carrierInvoices.id, input.invoiceId)).for("update");
    if (!doc) throw new NotFoundError("carrier_invoice");
    if (doc.status !== "active") return { voided: false, nextPostingId: null };
    if (input.expectedVersion !== undefined && input.expectedVersion !== doc.version) throw new ConflictError();
    // Документ, що проводитиме номер після анулювання (лише для групи без кредит-нот).
    let next: (typeof carrierInvoices.$inferSelect) | null = null;
    if (doc.posting && doc.documentKind !== "credit_note") {
      const others = await tx
        .select()
        .from(carrierInvoices)
        .where(and(eq(carrierInvoices.storeId, doc.storeId), eq(carrierInvoices.carrierCode, doc.carrierCode), eq(carrierInvoices.accountRef, doc.accountRef), eq(carrierInvoices.invoiceNumberNorm, doc.invoiceNumberNorm), eq(carrierInvoices.status, "active"), sql`${carrierInvoices.id} <> ${doc.id}`))
        .orderBy(asc(carrierInvoices.importedAt));
      next = choosePostingDoc(others.map((o) => ({ ...o, documentKind: o.documentKind as CarrierDocumentKind }))) ?? null;
    }
    const orderIds = [...new Set([...(await orderIdsOfInvoices(tx, [doc.id])), ...(next ? await orderIdsOfInvoices(tx, [next.id]) : [])])].sort();
    await lockFinanceOrders(tx, orderIds);
    const done = await tx
      .update(carrierInvoices)
      .set({ status: "voided", posting: false, voidedAt: now, voidReason: reason })
      .where(and(eq(carrierInvoices.id, doc.id), eq(carrierInvoices.status, "active")))
      .returning({ id: carrierInvoices.id });
    if (done.length === 0) throw new ConflictError();
    if (doc.posting) await unpostDocumentPeriodEntries(tx, ctx.actor, doc.id, { now, reasonCode: "invoice_voided" });
    if (next) {
      const settings = await loadFinanceSettings(tx);
      await tx.update(carrierInvoices).set({ posting: true }).where(eq(carrierInvoices.id, next.id));
      await postDocumentPeriodEntries(tx, ctx.actor, next.id, { now, vatPayer: settings.vatPayer });
    }
    if (orderIds.length) await syncOrderFinanceMany(tx, ctx.actor, orderIds, { now });
    await autoResolveForInvoice(tx, ctx, doc.id);
    await writeFinanceChange(tx, ctx.actor, {
      entityType: "carrier_invoice",
      entityId: doc.id,
      action: "void",
      before: { status: "active", version: doc.version },
      after: { status: "voided", version: doc.version },
      reason,
    });
    await writeAudit(tx, ctx.actor, "finance.invoice_voided", { type: "carrier_invoice", id: doc.id }, { invoiceId: doc.id, nextPostingId: next?.id ?? null });
    return { voided: true, nextPostingId: next?.id ?? null };
  });
}

export { DISCREPANCY_ACTIONS, type DiscrepancyAction } from "./discrepancy-actions";

/** Дата для форм (Київ). */
export const todayFor = (ctx: Pick<ServiceContext, "now">) => businessDate(ctx.now());
