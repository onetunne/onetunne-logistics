/**
 * Етап 6, WP5: ОЦІНКА документа перевізника перед записом (docs/stage6-design.md §7.3 кроки 3–4, §7.4–§7.6) — спільна
 * для «Перевірки» (крок 3, без записів) і «Збереження» (крок 4, у транзакції під FINANCE_IMPORT_LOCK), тож обидва
 * кроки бачать ті самі лічильники, розбіжності й рішення про проведення. ВНУТРІШНІЙ модуль: читає суми без перевірки
 * актора (сервіси import.server.ts викликають його після requireFinance); сторінки його не імпортують.
 *
 * Правила (ті самі, що модель WP12a tests/stage6/reference/model/invoice-import.ts):
 * - захист від повторів (§7.6): (а) той самий SHA-256 серед діючих документів перевізника → відмова; (б) той самий
 *   (перевізник, рахунок клієнта, нормалізований номер, вид) → відмова без «Замінити» (з причиною); (г) ≥ 50 % рядків
 *   мають той самий (номер, послуга, сума, валюта), що й діючий документ ІНШОГО номера → `similar_document`
 *   (збереження заблоковано без «Підтвердити як окремий» з причиною);
 * - для одного номера проводить рівно ОДИН документ: рядки специфікації > рядки рахунку > підсумок рахунку;
 *   кредит-нота проводить свої рядки окремо (власна група номера `CN:<номер>`, прив'язка до рахунку того самого номера);
 * - розбіжності §7.5: коди рядків (завжди); дублікати у файлі; тестовий номер у робочому режимі; для документа, що
 *   проводить, — повторне нарахування, вага, ручна вартість, кредит без нарахування, факт vs заморожений прогноз (на
 *   накладну), збиткова доставка (на замовлення), валюта; підсумок рахунку vs Σ рядків документа, що проводить.
 * Порівняння сум — у валюті порогів (`finance.shippingVariance.currency`, типово UAH), кожна сума — за курсом своєї дати;
 * немає курсу чи прогнозу — перевірка пропускається (не 0).
 * «Сума за рахунком» звіряється ПО ВАЛЮТІ (огляд S5, R4-11): з Σ рядків тієї самої валюти; рядки іншої валюти, які
 * підсумок не покриває, — теж розбіжність (`controlTotal.foreign`), збереження потребує підтвердження.
 * Підозрілі рядки підсумків (R4-08, rows.ts) — `suspectedTotals`; без рішення власника збереження заблоковано.
 */
import { and, asc, eq, inArray, isNull, notExists, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx } from "~/db/client.server";
import {
  carrierInvoiceLines,
  carrierInvoices,
  financeEntries,
  financeExpenses,
  orderExternalWaybills,
  orderFinance,
  orders,
  shipments,
  shippingForecastSnapshots,
} from "~/db/schema";
import type { CarrierDocumentKind, ChargeType, DiscrepancyCode } from "~/domain/finance";
import { assertSupportedCurrency, convertMinor, isSupportedCurrency, toMinorForCurrency } from "~/lib/decimal";
import { fromMinor, toMinor } from "~/lib/money";
import { businessDate } from "~/lib/periods";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { normalizeInvoiceNumber } from "~/modules/finance/core/waybills";
import { rateFor } from "~/modules/fx/rate-for.server";
import type { FinanceSettings } from "~/modules/settings/schema";
import {
  amountVsForecast,
  duplicatesInFile,
  isSimilarDocument,
  isTestNumberInProduction,
  manualCostConflict,
  matchLine,
  ORDER_LINE_CODES,
  SHIPMENT_COST_TYPES,
  SHIPPING_COST_TYPES,
  shippingLoss,
  tupleKey,
  weightMismatch,
  type LineCode,
  type LineMatch,
  type VarianceThresholds,
  type WaybillCandidate,
} from "./classify";
import { sumMinor, totalsByCurrency } from "./money-utils";
import type { CarrierImportProfile } from "./profile";
import { lineRef, mapRows, type ImportRowLine, type RowError, type SuspectedTotalReason, type TotalDecision } from "./rows";
import type { ParsedUpload } from "./parse.server";

const reversals = alias(financeEntries, "fe_imp_rev");

export interface ImportMeta {
  carrierCode: string;
  accountRef: string;
  documentKind: CarrierDocumentKind;
  /** Номер рахунку, введений власником (або з колонки / клітинки файлу). */
  invoiceNumber: string;
  invoiceDate: string | null;
  /** «Сума за рахунком» (необов'язково) — control_total. */
  controlTotal: string | null;
  controlCurrency: string | null;
}

export interface ImportMapping {
  sheetIndex: number;
  headerRow: number;
  profile: CarrierImportProfile;
}

export interface ImportOptions {
  replace?: { reason: string } | null;
  confirmSeparate?: { reason: string } | null;
  /** Рішення власника щодо підозрілих рядків підсумків (ключ `<аркуш>:<рядок>`, R4-08). */
  totalDecisions?: Readonly<Record<string, TotalDecision>> | null;
}

/** Рядок без номера, схожий на підсумок (R4-08), і рішення власника (null — немає: збереження заблоковано). */
export interface SuspectedTotal {
  ref: string;
  sheet: string;
  rowNumber: number;
  reason: SuspectedTotalReason;
  serviceName: string | null;
  amount: string;
  currency: string;
  decision: TotalDecision | null;
}

/** Звірка «Суми за рахунком» (R4-11): `lines` — Σ рядків валюти підсумку; `foreign` — Σ рядків інших валют. */
export interface ControlCheck {
  amount: string;
  currency: string;
  lines: string;
  mismatch: string | null;
  foreign: Record<string, string> | null;
}

/** Підсумок рахунку не збігається з рядками (сума або валюта). */
export const controlDiffers = (c: ControlCheck | null): boolean => Boolean(c && (c.mismatch !== null || c.foreign !== null));

export type ImportRefusal =
  | { code: "invoice_number_required" }
  | { code: "same_file"; invoiceId: string; invoiceNumber: string; importedAt: Date }
  | { code: "same_number_kind"; invoiceId: string; invoiceNumber: string; kind: CarrierDocumentKind; lines: number }
  | { code: "reason_required" }
  | { code: "similar_document"; invoiceId: string; invoiceNumber: string; kind: CarrierDocumentKind }
  | { code: "replace_target_mismatch" };

/** Група номера: (перевізник, рахунок клієнта, номер) — кредит-нота в окремій групі `CN:<номер>`. */
export function groupNumberNorm(kind: CarrierDocumentKind, invoiceNumber: string): string {
  const norm = normalizeInvoiceNumber(invoiceNumber).slice(0, 60);
  if (!norm) return "";
  return kind === "credit_note" ? `CN:${norm}` : norm;
}

/** Номер без префікса групи кредит-ноти (той самий номер рахунку — не «інший номер» для схожих документів). */
export const baseNumberNorm = (norm: string) => (norm.startsWith("CN:") ? norm.slice(3) : norm);

export interface PlannedLine extends ImportRowLine {
  index: number;
  code: LineCode;
  match: LineMatch;
  orderId: string | null;
  shipmentId: string | null;
  externalWaybillId: string | null;
  /** Номер замовлення (для показу, без персональних даних). */
  orderNumber: string | null;
  duplicate: boolean;
  serviceDate: string;
}

export interface PlannedDiscrepancy {
  type: DiscrepancyCode;
  /** Індекс рядка плану (null — рівень документа / накладної / замовлення). */
  lineIndex: number | null;
  orderId: string | null;
  shipmentId: string | null;
  /** Ключ накладної (`shipment:<id>` | `external:<id>`) для amount_vs_forecast. */
  waybillKey: string | null;
  /** Δ у валюті порогів (amount_vs_forecast, shipping_loss) або control − Σ рядків (invoice_total_mismatch). */
  amount: string | null;
  currency: string | null;
  /** Ручні витрати замовлення, які пропонується замінити (manual_cost_exists). */
  expenseIds?: string[];
  /** Документ, що конфліктує (possible_double_billing, similar_document). */
  otherInvoiceId?: string | null;
}

export interface ForecastVsActual {
  waybillKey: string;
  orderNumber: string | null;
  basis: string;
  forecast: string;
  forecastCurrency: string;
  actual: string | null;
  actualCurrency: string;
}

export interface ExistingDoc {
  id: string;
  documentKind: CarrierDocumentKind;
  accountRef: string;
  invoiceNumber: string;
  invoiceNumberNorm: string;
  status: string;
  posting: boolean;
  version: number;
  controlTotal: string | null;
  currency: string | null;
  rowCount: number;
  importedAt: Date;
  invoiceDate: string | null;
  fileSha256: string;
}

export interface ImportPlan {
  refusal: ImportRefusal | null;
  invoiceNumber: string;
  invoiceNumberNorm: string;
  invoiceDate: string | null;
  lines: PlannedLine[];
  totalLines: ImportRowLine[];
  rowErrors: RowError[];
  zeroRows: number;
  discrepancies: PlannedDiscrepancy[];
  /** Новий документ проводитиме витрати свого номера. */
  posting: boolean;
  /** Документ, що зараз проводить і перестане (нижчий пріоритет або замінена версія). */
  unpostDoc: ExistingDoc | null;
  /** Документ, що замінюється новою версією («Замінити»). */
  replacedDoc: ExistingDoc | null;
  /** Схожий документ, підтверджений як окремий. */
  similarDoc: ExistingDoc | null;
  /** Рахунок того самого номера (батько специфікації / кредит-ноти). */
  parentDoc: ExistingDoc | null;
  /** Специфікації / кредит-ноти, що отримають нового батька (новий рахунок). */
  childDocIds: string[];
  /** Документ, що проводитиме номер після збереження, якщо це не новий (напр. специфікація лишається). */
  postingDocAfter: ExistingDoc | "new" | null;
  controlTotal: ControlCheck | null;
  /** Підозрілі рядки підсумків (R4-08) з рішеннями власника. */
  suspectedTotals: SuspectedTotal[];
  /** «Сума за рахунком» (власника або єдиний рядок «Разом») — control_total документа. */
  control: { amount: string; currency: string } | null;
  replaces: { invoiceId: string; invoiceNumber: string; reversedCost: string; newCost: string; currency: string | null; lines: number } | null;
  summary: ImportSummary;
  forecastVsActual: ForecastVsActual[];
  /** Замовлення, яких торкається збереження (рядки нового, заміненого й знятого з проведення документів). */
  affectedOrderIds: string[];
  /** Ручні витрати, які замінюються («Замінити ручну»). */
  manualExpenseIds: string[];
  currency: string | null;
  periodFrom: string | null;
  periodTo: string | null;
}

export interface ImportSummary {
  lines: number;
  matched: number;
  unmatched: number;
  ambiguous: number;
  errors: number;
  duplicates: number;
  discrepancies: number;
  noNumber: { count: number; amount: string; byCurrency: Record<string, string> };
  totalRows: number;
  totalsByCurrency: Record<string, string>;
  fileTotalsByCurrency: Record<string, string>;
  posting: boolean;
  controlTotal: ImportPlan["controlTotal"];
  replaces: ImportPlan["replaces"];
  rowErrors: number;
  zeroRows: number;
  /** Підозрілі рядки підсумків без рішення власника (збереження заблоковано). */
  suspectedTotals: number;
  /** Рядки кредит-ноти з додатною сумою у файлі, проведені як кредит (R4-09). */
  signFlipped: number;
}

/** Діючі документи перевізника (магазин типово). */
async function loadActiveDocs(db: DbOrTx, carrierCode: string): Promise<ExistingDoc[]> {
  const rows = await db
    .select({
      id: carrierInvoices.id,
      documentKind: carrierInvoices.documentKind,
      accountRef: carrierInvoices.accountRef,
      invoiceNumber: carrierInvoices.invoiceNumber,
      invoiceNumberNorm: carrierInvoices.invoiceNumberNorm,
      status: carrierInvoices.status,
      posting: carrierInvoices.posting,
      version: carrierInvoices.version,
      controlTotal: carrierInvoices.controlTotal,
      currency: carrierInvoices.currency,
      rowCount: carrierInvoices.rowCount,
      importedAt: carrierInvoices.importedAt,
      invoiceDate: carrierInvoices.invoiceDate,
      fileSha256: carrierInvoices.fileSha256,
    })
    .from(carrierInvoices)
    .where(and(eq(carrierInvoices.storeId, DEFAULT_STORE_ID), eq(carrierInvoices.carrierCode, carrierCode), eq(carrierInvoices.status, "active")))
    .orderBy(asc(carrierInvoices.importedAt), asc(carrierInvoices.id));
  return rows.map((r) => ({ ...r, documentKind: r.documentKind as CarrierDocumentKind, currency: r.currency?.trim() ?? null }));
}

/** Документ, що проводить групу (§7.3): специфікація з рядками > рахунок з рядками > підсумок рахунку (≠ 0). */
export function choosePostingDoc<T extends { documentKind: CarrierDocumentKind; rowCount: number; controlTotal: string | null }>(docs: readonly T[]): T | null {
  const withLines = (d: T) => d.rowCount > 0;
  return (
    docs.find((d) => d.documentKind === "specification" && withLines(d)) ??
    docs.find((d) => d.documentKind === "invoice" && withLines(d)) ??
    docs.find((d) => d.documentKind === "invoice" && d.controlTotal !== null && toMinor(d.controlTotal) !== 0n) ??
    null
  );
}

/** Кандидати накладних для номерів (усі генерації відправлень; зовнішні номери). */
export async function loadCandidates(db: DbOrTx, norms: readonly string[]): Promise<Array<WaybillCandidate & { orderNumber: string }>> {
  const unique = [...new Set(norms)];
  const out: Array<WaybillCandidate & { orderNumber: string }> = [];
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const normExpr = sql<string>`upper(regexp_replace(${shipments.waybillNumber}, '\\s', '', 'g'))`;
    const ship = await db
      .select({
        id: shipments.id,
        orderId: shipments.orderId,
        carrierCode: shipments.carrierCode,
        norm: normExpr,
        status: shipments.status,
        handedOverAt: shipments.handedOverAt,
        weight: shipments.chargeableWeightGrams,
        orderNumber: orders.orderNumber,
        state: orderFinance.state,
      })
      .from(shipments)
      .innerJoin(orders, eq(orders.id, shipments.orderId))
      .leftJoin(orderFinance, eq(orderFinance.orderId, shipments.orderId))
      .where(inArray(normExpr, chunk));
    for (const s of ship) {
      out.push({
        kind: "shipment",
        id: s.id,
        orderId: s.orderId,
        carrierCode: s.carrierCode,
        numberNorm: s.norm,
        cancelled: s.status === "cancelled" || s.status === "failed",
        handedOver: s.handedOverAt !== null,
        orderState: s.state ?? null,
        weightGrams: s.weight,
        orderNumber: s.orderNumber,
      });
    }
    const ext = await db
      .select({ id: orderExternalWaybills.id, orderId: orderExternalWaybills.orderId, carrierCode: orderExternalWaybills.carrierCode, norm: orderExternalWaybills.numberNorm, orderNumber: orders.orderNumber, state: orderFinance.state })
      .from(orderExternalWaybills)
      .innerJoin(orders, eq(orders.id, orderExternalWaybills.orderId))
      .leftJoin(orderFinance, eq(orderFinance.orderId, orderExternalWaybills.orderId))
      .where(inArray(orderExternalWaybills.numberNorm, chunk));
    for (const e of ext) {
      out.push({ kind: "external", id: e.id, orderId: e.orderId, carrierCode: e.carrierCode, numberNorm: e.norm, cancelled: false, handedOver: true, orderState: e.state ?? null, weightGrams: null, orderNumber: e.orderNumber });
    }
  }
  return out;
}

/** Діючий рядок рахунку замовлення (документ діючий і проводить; зіставлений / вручну). */
interface ActiveOrderLine {
  id: string;
  invoiceId: string;
  orderId: string;
  waybillKey: string | null;
  chargeType: ChargeType;
  amount: string;
  currency: string;
  serviceDate: string;
}

async function loadActiveOrderLines(db: DbOrTx, orderIds: readonly string[], excludeInvoiceIds: readonly string[]): Promise<ActiveOrderLine[]> {
  if (orderIds.length === 0) return [];
  const conds: SQL[] = [
    inArray(carrierInvoiceLines.orderId, [...orderIds]),
    eq(carrierInvoices.status, "active"),
    eq(carrierInvoices.posting, true),
    inArray(carrierInvoiceLines.matchStatus, ["matched", "manual"]),
    inArray(carrierInvoiceLines.lineKind, ["charge", "credit"]),
  ];
  if (excludeInvoiceIds.length > 0) conds.push(sql`${carrierInvoices.id} not in (${sql.join(excludeInvoiceIds.map((x) => sql`${x}`), sql`, `)})`);
  const rows = await db
    .select({
      id: carrierInvoiceLines.id,
      invoiceId: carrierInvoices.id,
      orderId: carrierInvoiceLines.orderId,
      shipmentId: carrierInvoiceLines.shipmentId,
      externalWaybillId: carrierInvoiceLines.externalWaybillId,
      chargeType: carrierInvoiceLines.chargeType,
      amount: carrierInvoiceLines.amount,
      currency: carrierInvoiceLines.currency,
      chargeDate: carrierInvoiceLines.chargeDate,
      invoiceDate: carrierInvoices.invoiceDate,
      importedAt: carrierInvoices.importedAt,
    })
    .from(carrierInvoiceLines)
    .innerJoin(carrierInvoices, eq(carrierInvoices.id, carrierInvoiceLines.invoiceId))
    .where(and(...conds));
  return rows.map((r) => ({
    id: r.id,
    invoiceId: r.invoiceId,
    orderId: r.orderId!,
    waybillKey: r.shipmentId ? `shipment:${r.shipmentId}` : r.externalWaybillId ? `external:${r.externalWaybillId}` : null,
    chargeType: r.chargeType as ChargeType,
    amount: r.amount,
    currency: r.currency.trim(),
    serviceDate: r.chargeDate ?? r.invoiceDate ?? businessDate(r.importedAt),
  }));
}

/** Конвертер у валюту порогів за курсом дати (null — немає курсу). */
function converter(db: DbOrTx, target: string, mode: "demo" | "production") {
  const cache = new Map<string, bigint | null>();
  const rate = async (currency: string, date: string) => {
    const k = `${currency}|${date}`;
    if (!cache.has(k)) {
      const r = await rateFor(db, currency, date, { mode });
      cache.set(k, r.ok ? r.scaled : null);
    }
    return cache.get(k)!;
  };
  return async (amount: string, currency: string, date: string): Promise<bigint | null> => {
    if (!isSupportedCurrency(currency) || !isSupportedCurrency(target)) return null;
    const minor = toMinorForCurrency(amount, currency);
    if (currency === target) return minor;
    const px = await rate(currency, date);
    const py = await rate(target, date);
    if (px === null || py === null) return null;
    return convertMinor(minor, px, py, assertSupportedCurrency(target));
  };
}

export interface BuildPlanInput {
  parsed: ParsedUpload;
  meta: ImportMeta;
  mapping: ImportMapping;
  options: ImportOptions;
  settings: FinanceSettings;
  mode: "demo" | "production";
  now: Date;
  /** «Замінити» конкретний документ (зі сторінки рахунку): має збігатися з документом того самого номера й виду. */
  replaceInvoiceId?: string | null;
}

const waybillKeyOf = (c: WaybillCandidate | null) => (c ? (c.kind === "shipment" ? `shipment:${c.id}` : `external:${c.id}`) : null);

export async function buildImportPlan(db: DbOrTx, input: BuildPlanInput): Promise<ImportPlan> {
  const { parsed, meta, mapping, settings, mode } = input;
  const sheet = parsed.sheets[mapping.sheetIndex];
  const mapped = sheet
    ? mapRows(sheet, mapping.headerRow, mapping.profile, { documentKind: meta.documentKind, totalDecisions: input.options.totalDecisions ?? null })
    : { lines: [], errors: [], zeroRows: 0, invoiceNumberFromFile: null, invoiceDateFromFile: null, signFlipped: 0 };
  const decisions = input.options.totalDecisions ?? {};
  const suspectedTotals: SuspectedTotal[] = mapped.lines
    .filter((l) => l.suspectedTotal !== null)
    .map((l) => ({ ref: lineRef(l), sheet: l.sheet, rowNumber: l.rowNumber, reason: l.suspectedTotal!, serviceName: l.serviceName, amount: l.amount, currency: l.currency, decision: decisions[lineRef(l)] ?? null }));
  const invoiceNumber = (meta.invoiceNumber.trim() || mapped.invoiceNumberFromFile || "").slice(0, 64);
  const invoiceNumberNorm = groupNumberNorm(meta.documentKind, invoiceNumber);
  const invoiceDate = meta.invoiceDate || mapped.invoiceDateFromFile || null;
  const chargeRows = mapped.lines.filter((l) => l.lineKind !== "total");
  const totalLines = mapped.lines.filter((l) => l.lineKind === "total");

  // Зіставлення.
  const candidates = await loadCandidates(db, chargeRows.map((l) => l.waybillNorm).filter((x): x is string => x !== null));
  const orderNumberOf = new Map(candidates.map((c) => [c.orderId, c.orderNumber]));
  const dupIdx = new Set(duplicatesInFile(chargeRows));
  const fallbackDate = invoiceDate ?? businessDate(input.now);
  const lines: PlannedLine[] = chargeRows.map((l, index) => {
    const match = matchLine(l, meta.carrierCode, candidates);
    const toOrder = ORDER_LINE_CODES.has(match.code);
    const c = match.candidate;
    return {
      ...l,
      index,
      code: match.code,
      match,
      orderId: toOrder ? match.orderId : null,
      shipmentId: c && c.kind === "shipment" && (toOrder || match.code === "shipment_cancelled") ? c.id : null,
      externalWaybillId: c && c.kind === "external" && toOrder ? c.id : null,
      orderNumber: match.foundOrderId ? (orderNumberOf.get(match.foundOrderId) ?? null) : null,
      duplicate: dupIdx.has(index),
      serviceDate: l.chargeDate ?? fallbackDate,
    };
  });

  // Документи перевізника.
  const active = await loadActiveDocs(db, meta.carrierCode);
  const accountRef = meta.accountRef.trim().slice(0, 64);
  const sameGroup = (d: ExistingDoc) => d.accountRef === accountRef && d.invoiceNumberNorm === invoiceNumberNorm;
  const sameBase = (d: ExistingDoc) => d.accountRef === accountRef && baseNumberNorm(d.invoiceNumberNorm) === baseNumberNorm(invoiceNumberNorm);
  let refusal: ImportRefusal | null = null;
  const sameFile = active.find((d) => d.fileSha256 === parsed.sha256);
  const sameKind = active.find((d) => sameGroup(d) && d.documentKind === meta.documentKind) ?? null;
  const replaceReason = input.options.replace?.reason.trim() ?? "";
  const separateReason = input.options.confirmSeparate?.reason.trim() ?? "";
  if (!invoiceNumberNorm) refusal = { code: "invoice_number_required" };
  else if (sameFile) refusal = { code: "same_file", invoiceId: sameFile.id, invoiceNumber: sameFile.invoiceNumber, importedAt: sameFile.importedAt };
  else if (sameKind && !input.options.replace) refusal = { code: "same_number_kind", invoiceId: sameKind.id, invoiceNumber: sameKind.invoiceNumber, kind: sameKind.documentKind, lines: sameKind.rowCount };
  else if ((input.options.replace && !replaceReason) || (input.options.confirmSeparate && !separateReason)) refusal = { code: "reason_required" };
  else if (input.replaceInvoiceId && (!sameKind || sameKind.id !== input.replaceInvoiceId)) refusal = { code: "replace_target_mismatch" };
  const replacedDoc = input.options.replace && sameKind ? sameKind : null;

  // (г) схожий документ іншого номера.
  const otherDocs = active.filter((d) => !sameBase(d));
  const newKeys = lines.map(tupleKey);
  const otherKeysByDoc = new Map<string, Set<string>>();
  if (otherDocs.length > 0 && lines.length > 0) {
    const norms = [...new Set(lines.map((l) => l.waybillNorm).filter((x): x is string => x !== null))];
    const noNumberAmounts = [...new Set(lines.filter((l) => !l.waybillNorm).map((l) => l.amount))];
    const conds: SQL[] = [];
    if (norms.length > 0) conds.push(inArray(carrierInvoiceLines.waybillNorm, norms));
    if (noNumberAmounts.length > 0) conds.push(and(isNull(carrierInvoiceLines.waybillNorm), inArray(carrierInvoiceLines.amount, noNumberAmounts))!);
    if (conds.length > 0) {
      const rows = await db
        .select({ invoiceId: carrierInvoiceLines.invoiceId, waybillNorm: carrierInvoiceLines.waybillNorm, waybillRaw: carrierInvoiceLines.waybillRaw, serviceName: carrierInvoiceLines.serviceName, amount: carrierInvoiceLines.amount, currency: carrierInvoiceLines.currency })
        .from(carrierInvoiceLines)
        .where(and(inArray(carrierInvoiceLines.invoiceId, otherDocs.map((d) => d.id)), inArray(carrierInvoiceLines.lineKind, ["charge", "credit"]), or(...conds)));
      for (const r of rows) {
        const set = otherKeysByDoc.get(r.invoiceId) ?? new Set<string>();
        set.add(tupleKey({ ...r, currency: r.currency.trim() }));
        otherKeysByDoc.set(r.invoiceId, set);
      }
    }
  }
  const similar = otherDocs.find((d) => isSimilarDocument(newKeys, otherKeysByDoc.get(d.id) ?? new Set())) ?? null;
  if (!refusal && similar && !input.options.confirmSeparate) refusal = { code: "similar_document", invoiceId: similar.id, invoiceNumber: similar.invoiceNumber, kind: similar.documentKind };

  // Контрольна сума: «Сума за рахунком» власника або єдиний рядок «Разом» файлу (одна валюта).
  const fileTotals = totalsByCurrency(totalLines);
  let control: { amount: string; currency: string } | null = null;
  if (meta.controlTotal) control = { amount: meta.controlTotal, currency: meta.controlCurrency ?? (Object.keys(totalsByCurrency(lines))[0] ?? settings.reportingCurrency) };
  else if (totalLines.length === 1) control = { amount: totalLines[0]!.amount, currency: totalLines[0]!.currency };

  // Проведення групи після збереження.
  const newDoc = { id: "new", documentKind: meta.documentKind, rowCount: lines.length, controlTotal: meta.documentKind === "invoice" && control ? control.amount : null };
  const groupDocs = active.filter((d) => sameGroup(d) && d.id !== replacedDoc?.id);
  let posting = false;
  let unpostDoc: ExistingDoc | null = null;
  let postingDocAfter: ExistingDoc | "new" | null = null;
  const before = active.find((d) => sameGroup(d) && d.posting) ?? null;
  if (meta.documentKind === "credit_note") {
    posting = lines.length > 0;
    postingDocAfter = posting ? "new" : null;
    if (replacedDoc?.posting) unpostDoc = replacedDoc;
  } else {
    const after = choosePostingDoc<ExistingDoc | typeof newDoc>([...groupDocs.filter((d) => d.documentKind !== "credit_note"), newDoc]);
    posting = after?.id === "new";
    postingDocAfter = after === null ? null : after.id === "new" ? "new" : (after as ExistingDoc);
    if (before && (before.id === replacedDoc?.id || before.id !== (after?.id ?? null))) unpostDoc = before;
  }
  const parentDoc =
    meta.documentKind === "invoice" ? null : (active.find((d) => sameBase(d) && d.documentKind === "invoice" && d.id !== replacedDoc?.id) ?? null);
  const childDocIds = meta.documentKind === "invoice" ? active.filter((d) => sameBase(d) && d.documentKind !== "invoice").map((d) => d.id) : [];

  // Суми.
  const costRowsOf = async (d: ExistingDoc) =>
    (await db.select({ amount: carrierInvoiceLines.amount, currency: carrierInvoiceLines.currency }).from(carrierInvoiceLines).where(and(eq(carrierInvoiceLines.invoiceId, d.id), inArray(carrierInvoiceLines.lineKind, ["charge", "credit"])))).map((r) => ({
      amount: r.amount,
      currency: r.currency.trim(),
    }));
  const costOf = async (d: ExistingDoc): Promise<string> => {
    if (d.rowCount > 0) return fromMinor(sumMinor((await costRowsOf(d)).map((r) => r.amount)));
    return d.controlTotal ?? "0.00";
  };
  const newCost = lines.length > 0 ? fromMinor(sumMinor(lines.map((l) => l.amount))) : (newDoc.controlTotal ?? "0.00");
  const replaces =
    unpostDoc && posting
      ? { invoiceId: unpostDoc.id, invoiceNumber: unpostDoc.invoiceNumber, reversedCost: await costOf(unpostDoc), newCost, currency: unpostDoc.currency, lines: lines.length }
      : null;

  // Підсумок рахунку vs Σ рядків документа, що проводить (§7.3).
  let controlTotal: ImportPlan["controlTotal"] = null;
  if (meta.documentKind !== "credit_note") {
    const invoiceControl =
      meta.documentKind === "invoice" && control
        ? control
        : (() => {
            const inv = groupDocs.find((d) => d.documentKind === "invoice" && d.controlTotal !== null);
            return inv ? { amount: inv.controlTotal!, currency: inv.currency ?? control?.currency ?? settings.reportingCurrency } : control;
          })();
    // Σ рядків документа, що проводить, ПО ВАЛЮТІ (R4-11): підсумок звіряється з рядками своєї валюти.
    let posterByCurrency: Record<string, string> | null = null;
    if (posting && lines.length > 0) posterByCurrency = totalsByCurrency(lines);
    else if (postingDocAfter && postingDocAfter !== "new" && postingDocAfter.rowCount > 0) posterByCurrency = totalsByCurrency(await costRowsOf(postingDocAfter));
    if (invoiceControl && posterByCurrency !== null) {
      const same = posterByCurrency[invoiceControl.currency] ?? "0.00";
      const foreign = Object.entries(posterByCurrency).filter(([c, a]) => c !== invoiceControl.currency && toMinor(a) !== 0n);
      const d = toMinor(invoiceControl.amount) - toMinor(same);
      controlTotal = {
        amount: fromMinor(toMinor(invoiceControl.amount)),
        currency: invoiceControl.currency,
        lines: fromMinor(toMinor(same)),
        mismatch: d === 0n ? null : fromMinor(d),
        foreign: foreign.length > 0 ? Object.fromEntries(foreign) : null,
      };
    }
  }

  // Розбіжності.
  const disc: PlannedDiscrepancy[] = [];
  const add = (type: DiscrepancyCode, line: PlannedLine | null, extra: Partial<PlannedDiscrepancy> = {}) =>
    disc.push({
      type,
      lineIndex: line?.index ?? null,
      orderId: line ? (line.orderId ?? line.match.foundOrderId) : null,
      shipmentId: line?.shipmentId ?? null,
      waybillKey: line ? waybillKeyOf(line.match.candidate) : null,
      amount: null,
      currency: null,
      ...extra,
    });
  for (const l of lines) {
    if (l.code !== "matched" && l.code !== "no_number") add(l.code, l);
    if (isTestNumberInProduction(l.numberClass, mode)) add("test_waybill_in_production", l);
  }
  for (const l of lines) if (l.duplicate) add("duplicate_in_file", l);

  const variance = settings.shippingVariance;
  const vc = variance.currency;
  const thresholds: VarianceThresholds = {
    percent: variance.percent,
    minMinor: toMinorForCurrency(variance.minAmount, vc),
    weightPercent: variance.weightPercent,
    weightMinGrams: variance.weightMinGrams,
    lossMinMinor: toMinorForCurrency(variance.lossMinAmount, vc),
  };
  const conv = converter(db, vc, mode);
  const forecastVsActual: ForecastVsActual[] = [];
  const manualExpenseIds: string[] = [];
  const orderLines = lines.filter((l) => l.orderId !== null);
  const orderIds = [...new Set(orderLines.map((l) => l.orderId!))];
  if (posting && lines.length > 0) {
    // Повторне нарахування: той самий кортеж в іншому діючому документі іншого номера.
    const otherAll = new Set([...otherKeysByDoc.values()].flatMap((s) => [...s]));
    for (const l of lines) if (otherAll.has(tupleKey(l))) add("possible_double_billing", l, { otherInvoiceId: [...otherKeysByDoc.entries()].find(([, s]) => s.has(tupleKey(l)))?.[0] ?? null });
    const exclude = [unpostDoc?.id, replacedDoc?.id].filter((x): x is string => Boolean(x));
    const existing = await loadActiveOrderLines(db, orderIds, exclude);
    const linesNow = [
      ...existing,
      ...orderLines.map((l) => ({ id: `new:${l.index}`, invoiceId: "new", orderId: l.orderId!, waybillKey: waybillKeyOf(l.match.candidate), chargeType: l.chargeType, amount: l.amount, currency: l.currency, serviceDate: l.serviceDate })),
    ];
    // Ручні витрати замовлень (доставка / мито).
    const manual = orderIds.length
      ? await db
          .select({ id: financeExpenses.id, orderId: financeExpenses.orderId, category: financeExpenses.category })
          .from(financeExpenses)
          .where(and(inArray(financeExpenses.orderId, orderIds), eq(financeExpenses.status, "active"), inArray(financeExpenses.category, ["shipping_cost", "duties_paid"])))
      : [];
    for (const l of orderLines) {
      if (l.billedWeightGrams !== null && l.match.candidate?.weightGrams && weightMismatch(l.billedWeightGrams, l.match.candidate.weightGrams, thresholds)) add("weight_mismatch", l);
      const mine = manual.filter((m) => m.orderId === l.orderId);
      const conflict = manualCostConflict({ shipping: mine.some((m) => m.category === "shipping_cost"), duties: mine.some((m) => m.category === "duties_paid") }, l.chargeType);
      if (conflict) {
        const ids = mine.filter((m) => m.category === conflict).map((m) => m.id);
        manualExpenseIds.push(...ids);
        add("manual_cost_exists", l, { expenseIds: ids });
      }
      if (toMinor(l.amount) < 0n && !linesNow.some((x) => x.waybillKey === waybillKeyOf(l.match.candidate) && x.id !== `new:${l.index}` && toMinor(x.amount) > 0n)) add("credit_without_charge", l);
    }
    // Факт vs заморожений прогноз — на накладну (вартість відправлення, §7.7).
    const keys = [...new Set(orderLines.map((l) => waybillKeyOf(l.match.candidate)).filter((x): x is string => x !== null))];
    const snaps = keys.length
      ? await db
          .select({ orderId: shippingForecastSnapshots.orderId, key: shippingForecastSnapshots.waybillKey, basis: shippingForecastSnapshots.basis, amount: shippingForecastSnapshots.amount, currency: shippingForecastSnapshots.currency, recognizedOn: orderFinance.recognizedOn, frozenAt: shippingForecastSnapshots.frozenAt })
          .from(shippingForecastSnapshots)
          .leftJoin(orderFinance, eq(orderFinance.orderId, shippingForecastSnapshots.orderId))
          .where(and(inArray(shippingForecastSnapshots.orderId, orderIds), inArray(shippingForecastSnapshots.waybillKey, keys)))
      : [];
    for (const key of keys) {
      const snap = snaps.find((s) => s.key === key);
      const own = linesNow.filter((x) => x.waybillKey === key && SHIPMENT_COST_TYPES.has(x.chargeType));
      let actual: bigint | null = 0n;
      for (const x of own) {
        const c = await conv(x.amount, x.currency, x.serviceDate);
        if (c === null) {
          actual = null;
          break;
        }
        actual += c;
      }
      const sample = orderLines.find((l) => waybillKeyOf(l.match.candidate) === key)!;
      if (!snap || snap.amount === null || !snap.currency) continue;
      const fxOn = snap.recognizedOn ?? businessDate(snap.frozenAt);
      const forecast = await conv(snap.amount, snap.currency.trim(), fxOn);
      forecastVsActual.push({ waybillKey: key, orderNumber: sample.orderNumber, basis: snap.basis, forecast: snap.amount, forecastCurrency: snap.currency.trim(), actual: actual === null ? null : fromMinor(actual), actualCurrency: vc });
      if (actual === null || forecast === null) continue;
      if (amountVsForecast(actual, forecast, thresholds)) add("amount_vs_forecast", null, { orderId: snap.orderId, waybillKey: key, shipmentId: key.startsWith("shipment:") ? key.slice(9) : null, amount: fromMinor(actual - forecast), currency: vc });
      // Валюта рядка ≠ валюти прогнозу (порівняння вище — після конвертації).
      for (const l of orderLines) if (waybillKeyOf(l.match.candidate) === key && l.currency !== snap.currency.trim()) add("currency_mismatch", l);
    }
    // Збиткова доставка — на замовлення: факт доставки − сплачено покупцем (sales_shipping).
    const paidRows = orderIds.length
      ? await db
          .select({ orderId: financeEntries.orderId, amount: financeEntries.amount, currency: financeEntries.currency, fxOn: financeEntries.fxOn })
          .from(financeEntries)
          .where(
            and(
              inArray(financeEntries.orderId, orderIds),
              eq(financeEntries.category, "sales_shipping"),
              isNull(financeEntries.reversesEntryId),
              notExists(db.select({ one: sql`1` }).from(reversals).where(eq(reversals.reversesEntryId, financeEntries.id))),
            ),
          )
      : [];
    for (const orderId of orderIds) {
      const paid = paidRows.filter((p) => p.orderId === orderId);
      if (paid.length === 0) continue;
      let paidMinor: bigint | null = 0n;
      for (const p of paid) {
        const c = await conv(p.amount, p.currency.trim(), p.fxOn);
        if (c === null) {
          paidMinor = null;
          break;
        }
        paidMinor += c;
      }
      let actual: bigint | null = 0n;
      for (const x of linesNow.filter((y) => y.orderId === orderId && SHIPPING_COST_TYPES.has(y.chargeType))) {
        const c = await conv(x.amount, x.currency, x.serviceDate);
        if (c === null) {
          actual = null;
          break;
        }
        actual += c;
      }
      if (paidMinor === null || actual === null) continue;
      const r = shippingLoss(actual, paidMinor, thresholds);
      if (r.flagged) add("shipping_loss", null, { orderId, amount: fromMinor(r.lossMinor), currency: vc });
    }
  }
  if (controlDiffers(controlTotal)) add("invoice_total_mismatch", null, { amount: controlTotal!.mismatch, currency: controlTotal!.currency });

  const noNumber = lines.filter((l) => l.code === "no_number");
  const charges = lines;
  const currencies = [...new Set(charges.map((l) => l.currency))];
  const dates = lines.map((l) => l.chargeDate).filter((x): x is string => Boolean(x)).sort();
  const summary: ImportSummary = {
    lines: lines.length,
    matched: lines.filter((l) => l.code === "matched").length,
    unmatched: lines.filter((l) => l.code === "unmatched_waybill").length,
    ambiguous: lines.filter((l) => l.code === "ambiguous_match").length,
    errors: lines.filter((l) => l.code === "invalid_number").length + mapped.errors.length,
    duplicates: dupIdx.size,
    discrepancies: disc.length,
    noNumber: { count: noNumber.length, amount: fromMinor(sumMinor(noNumber.map((l) => l.amount))), byCurrency: totalsByCurrency(noNumber) },
    totalRows: totalLines.length,
    totalsByCurrency: totalsByCurrency(lines),
    fileTotalsByCurrency: fileTotals,
    posting,
    controlTotal,
    replaces,
    rowErrors: mapped.errors.length,
    zeroRows: mapped.zeroRows,
    suspectedTotals: suspectedTotals.filter((x) => x.decision === null).length,
    signFlipped: mapped.signFlipped,
  };
  const affected = new Set<string>(orderIds);
  for (const d of [unpostDoc, replacedDoc]) {
    if (!d) continue;
    const rows = await db.selectDistinct({ orderId: carrierInvoiceLines.orderId }).from(carrierInvoiceLines).where(eq(carrierInvoiceLines.invoiceId, d.id));
    for (const r of rows) if (r.orderId) affected.add(r.orderId);
  }
  return {
    refusal,
    invoiceNumber,
    invoiceNumberNorm,
    invoiceDate,
    lines,
    totalLines,
    rowErrors: mapped.errors,
    zeroRows: mapped.zeroRows,
    discrepancies: disc,
    posting,
    unpostDoc,
    replacedDoc,
    similarDoc: input.options.confirmSeparate ? similar : null,
    parentDoc,
    childDocIds,
    postingDocAfter,
    controlTotal,
    suspectedTotals,
    control,
    replaces,
    summary,
    forecastVsActual,
    affectedOrderIds: [...affected].sort(),
    manualExpenseIds: [...new Set(manualExpenseIds)].sort(),
    currency: currencies.length === 1 ? currencies[0]! : (control?.currency ?? null),
    periodFrom: dates[0] ?? null,
    periodTo: dates[dates.length - 1] ?? null,
  };
}
