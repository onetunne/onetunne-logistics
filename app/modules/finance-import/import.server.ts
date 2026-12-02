/**
 * Етап 6, WP5: майстер імпорту рахунків / специфікацій / кредит-нот перевізника (docs/stage6-design.md §7.3, §18.5) —
 * СЕРВІСИ ВЛАСНИКА (`requireFinance("manage")` першим рядком; читання файлу без запису — теж лише власник, бо файл може
 * містити дані отримувачів). Сервер файл НЕ зберігає: браузер надсилає його на кожному кроці; збереження повторно
 * розбирає файл і перевіряє SHA-256 тим самим, що в «Перевірці».
 *
 * 1 «Файл» → inspectImport: аркуші, кандидати рядка заголовка, підказка колонок (або профіль за підписом).
 * 3 «Перевірка» → checkImport: та сама оцінка, що й збереження (plan.server.ts), без записів.
 * 4 «Збереження» → saveImport: одна транзакція під `pg_advisory_xact_lock(FINANCE_IMPORT_LOCK, перевізник|рахунок|номер)`,
 *   ідемпотентно за `operation_id`: перевірки дублікатів → документ і рядки (лише зіставлені поля) → зняття з
 *   проведення документа нижчого пріоритету / заміненої версії (сторно) → проведення нерозподілених рядків нового →
 *   «Замінити ручну» (анулювання ручної витрати доставки / мита, типово так) → syncOrderFinanceMany усіх зачеплених
 *   замовлень (FINO одним упорядкованим набором ДО першої синхронізації; записи `inv:` проводить WP4) → розбіжності →
 *   історія змін і журнал дій (`finance.invoice_imported {invoiceId, lines, matched}` — без номерів і сум).
 * Два одночасні збереження того самого рахунку: виграє одне (блокування + унікальні індекси), друге отримує «вже
 * імпортовано» (tests/stage6/import/concurrency-pg.test.ts).
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "~/db/client.server";
import { carrierInvoiceLines, carrierInvoices, financeDiscrepancies, financeExpenses } from "~/db/schema";
import { CARRIER_DOCUMENT_KINDS, type CarrierDocumentKind } from "~/domain/finance";
import { ConflictError, DomainError } from "~/lib/errors";
import { toMinor } from "~/lib/money";
import { parseOwnerAmount } from "~/lib/decimal";
import { parseIsoDate } from "~/lib/periods";
import { writeAudit } from "~/modules/audit/audit.server";
import { voidExpense } from "~/modules/expenses/expenses.server";
import { requireFinance } from "~/modules/finance/core/access.server";
import { writeFinanceChange } from "~/modules/finance/core/change-log.server";
import { autoResolveDiscrepancy, discrepancyKey, openDiscrepancy, resolveDiscrepancy } from "~/modules/finance/core/discrepancies.server";
import { lockFinanceImport, lockFinanceOperation, lockFinanceOrders } from "~/modules/finance/core/locks.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { normalizeInvoiceNumber } from "~/modules/finance/core/waybills";
import { syncOrderFinanceMany } from "~/modules/order-finance/sync.server";
import type { ServiceContext } from "~/server/types";
import { carrierOptionsFor, isKnownImportCarrier } from "./carriers";
import { PREVIEW_ROWS } from "./limits";
import { buildImportPlan, baseNumberNorm, controlDiffers, type ImportMapping, type ImportMeta, type ImportPlan, type ImportRefusal, type PlannedLine } from "./plan.server";
import { parseUpload, type ParseRefusal, type ParseUploadOptions, type UploadInput } from "./parse.server";
import { carrierImportProfileSchema, findHeaderCandidates, headerCells, suggestColumns, type CarrierImportProfile } from "./profile";
import { findProfileBySignature, headerSignature } from "./profiles.server";
import { mapRows, type TotalDecision } from "./rows";
import { cellText } from "./values";
import { orderIdsOfInvoices, postDocumentPeriodEntries, unpostDocumentPeriodEntries } from "./posting.server";

type Ctx = Pick<ServiceContext, "db" | "actor" | "mode" | "now">;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------------------------------------------
// Вхід
// ---------------------------------------------------------------------------------------------------------------

export interface RawImportMeta {
  carrierCode: string;
  accountRef?: string;
  documentKind: string;
  invoiceNumber?: string;
  invoiceDate?: string;
  controlTotal?: string;
  controlCurrency?: string;
}

/** Перевірка полів кроку 1 (помилки — DomainError з кодом financeShipping.error.*). */
export function validateMeta(ctx: Pick<ServiceContext, "mode">, raw: RawImportMeta): ImportMeta {
  if (!isKnownImportCarrier(ctx.mode, raw.carrierCode)) throw new DomainError("financeShipping.error.carrierInvalid", 400);
  if (!(CARRIER_DOCUMENT_KINDS as readonly string[]).includes(raw.documentKind)) throw new DomainError("financeShipping.error.kindInvalid", 400);
  const invoiceDate = (raw.invoiceDate ?? "").trim();
  if (invoiceDate && !parseIsoDate(invoiceDate)) throw new DomainError("financeShipping.error.invoiceDateInvalid", 400);
  let controlTotal: string | null = null;
  if ((raw.controlTotal ?? "").trim()) {
    const p = parseOwnerAmount(raw.controlTotal);
    if (!p.ok) throw new DomainError(p.error, 400);
    controlTotal = p.value;
  }
  const controlCurrency = (raw.controlCurrency ?? "").trim().toUpperCase();
  if (controlCurrency && !/^[A-Z]{3}$/.test(controlCurrency)) throw new DomainError("finance.error.unsupportedCurrency", 400, { currency: controlCurrency.slice(0, 8) });
  return {
    carrierCode: raw.carrierCode,
    accountRef: (raw.accountRef ?? "").replace(/\s+/g, "").slice(0, 64),
    documentKind: raw.documentKind as CarrierDocumentKind,
    invoiceNumber: (raw.invoiceNumber ?? "").trim().slice(0, 64),
    invoiceDate: invoiceDate || null,
    controlTotal,
    controlCurrency: controlCurrency || null,
  };
}

export interface RawMapping {
  sheetIndex: number;
  headerRow: number;
  profile: unknown;
}

export function validateMapping(raw: RawMapping): ImportMapping {
  if (!Number.isInteger(raw.sheetIndex) || raw.sheetIndex < 0 || raw.sheetIndex > 49) throw new DomainError("financeShipping.error.sheetInvalid", 400);
  if (!Number.isInteger(raw.headerRow) || raw.headerRow < 1 || raw.headerRow > 30) throw new DomainError("financeShipping.error.headerRowInvalid", 400);
  const profile = carrierImportProfileSchema.safeParse(raw.profile);
  if (!profile.success) throw new DomainError("financeShipping.error.mappingInvalid", 400);
  return { sheetIndex: raw.sheetIndex, headerRow: raw.headerRow, profile: profile.data };
}

/** Відмова розбору / перевірки — код для i18n (financeShipping.refusal.<код>) і параметри. */
export interface ImportRefusalView {
  code: string;
  params: Record<string, string | number>;
  /** Посилання на документ, що заважає. */
  invoiceId?: string;
}

function parseRefusalView(r: ParseRefusal): ImportRefusalView {
  if (r.code === "file_too_large") return { code: r.code, params: { size: r.size, max: r.max } };
  return { code: r.code, params: {} };
}

function planRefusalView(r: ImportRefusal): ImportRefusalView {
  switch (r.code) {
    case "same_file":
      return { code: r.code, params: { number: r.invoiceNumber, at: r.importedAt.toISOString() }, invoiceId: r.invoiceId };
    case "same_number_kind":
      return { code: `same_number_kind.${r.kind}`, params: { number: r.invoiceNumber, lines: r.lines }, invoiceId: r.invoiceId };
    case "similar_document":
      return { code: r.code, params: { number: r.invoiceNumber }, invoiceId: r.invoiceId };
    default:
      return { code: r.code, params: {} };
  }
}

/**
 * Рішення власника щодо підозрілих рядків підсумків (R4-08): `{ "<аркуш>:<рядок>": "total" | "charge" }`. Невідомі
 * значення відкидаються (рішення немає → збереження заблоковано), не більше 500 рядків.
 */
export function validateTotalDecisions(raw: unknown): Record<string, TotalDecision> {
  const out: Record<string, TotalDecision> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 500)) {
    if (k.length <= 100 && /:\d{1,6}$/.test(k) && (v === "total" || v === "charge")) out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 1 → 2
// ---------------------------------------------------------------------------------------------------------------

export interface InspectResult {
  ok: true;
  fileKind: string;
  sha256: string;
  size: number;
  encoding: string | null;
  delimiter: string | null;
  sheets: Array<{ index: number; name: string; rows: number; header: string[]; sample: string[][] }>;
  sheetIndex: number;
  headerRow: number;
  /** Нормалізовані клітинки вибраного рядка заголовка (повні) — підпис профілю «Зберегти як профіль». */
  headerCells: string[];
  profile: Omit<CarrierImportProfile, "decimalSeparator"> & { decimalSeparator: CarrierImportProfile["decimalSeparator"] | null };
  appliedProfile: { id: string; name: string; version: number } | null;
}

const SAMPLE_ROWS = 3;
const SAMPLE_CELL = 40;

/** Перегляд файлу: аркуші, рядок заголовка, підказка колонок / профіль за підписом. Без записів. */
export async function inspectImport(
  ctx: Ctx,
  input: { upload: UploadInput; carrierCode: string; sheetIndex?: number; headerRow?: number; parse?: ParseUploadOptions },
): Promise<InspectResult | { ok: false; refusal: ImportRefusalView }> {
  requireFinance(ctx, "manage");
  if (!isKnownImportCarrier(ctx.mode, input.carrierCode)) throw new DomainError("financeShipping.error.carrierInvalid", 400);
  const r = await parseUpload(input.upload, input.parse);
  if (!r.ok) return { ok: false, refusal: parseRefusalView(r) };
  const { sheets } = r.parsed;
  const candidates = findHeaderCandidates(sheets);
  const sheetIndex = input.sheetIndex !== undefined && sheets[input.sheetIndex] ? input.sheetIndex : (candidates[0]?.sheetIndex ?? 0);
  const best = candidates.find((c) => c.sheetIndex === sheetIndex);
  const headerRow = input.headerRow !== undefined && input.headerRow >= 1 && input.headerRow <= 30 ? input.headerRow : (best?.headerRow ?? 1);
  const sheet = sheets[sheetIndex];
  const cells = sheet ? headerCells(sheet, headerRow) : [];
  const applied = sheet ? await findProfileBySignature(ctx.db, input.carrierCode, headerSignature(cells)) : null;
  const suggested = suggestColumns(cells);
  const defaults = carrierImportProfileSchema.safeParse({ columns: { ...suggested, waybill: suggested.waybill ?? 0, amount: suggested.amount ?? 1 }, decimalSeparator: ",", constCurrency: suggested.currency === null ? "UAH" : null });
  const profile = applied
    ? applied.config
    : { ...(defaults.success ? defaults.data : carrierImportProfileSchema.parse({ columns: { waybill: 0, amount: 1 }, decimalSeparator: ",", constCurrency: "UAH" })), columns: suggested, decimalSeparator: null, csvDelimiter: r.parsed.delimiter as CarrierImportProfile["csvDelimiter"] };
  return {
    ok: true,
    fileKind: r.parsed.fileKind,
    sha256: r.parsed.sha256,
    size: r.parsed.size,
    encoding: r.parsed.encoding,
    delimiter: r.parsed.delimiter,
    sheets: sheets.map((s, index) => {
      const hr = index === sheetIndex ? headerRow : (candidates.find((c) => c.sheetIndex === index)?.headerRow ?? 1);
      return {
        index,
        name: s.name,
        rows: s.rows.length,
        header: (s.rows[hr - 1] ?? []).map((c) => cellText(c).slice(0, SAMPLE_CELL)),
        sample: s.rows.slice(hr, hr + SAMPLE_ROWS).map((row) => row.map((c) => cellText(c).slice(0, SAMPLE_CELL))),
      };
    }),
    sheetIndex,
    headerRow,
    headerCells: cells,
    profile,
    appliedProfile: applied ? { id: applied.id, name: applied.name, version: applied.version } : null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 3 — «Перевірка» (без записів)
// ---------------------------------------------------------------------------------------------------------------

export interface PreviewLine {
  sheet: string;
  rowNumber: number;
  waybill: string | null;
  code: PlannedLine["code"];
  orderNumber: string | null;
  service: string | null;
  chargeType: string;
  amount: string;
  currency: string;
  duplicate: boolean;
  discrepancies: string[];
}

export interface CheckResult {
  ok: true;
  sha256: string;
  refusal: ImportRefusalView | null;
  invoiceNumber: string;
  summary: ImportPlan["summary"];
  /** Що саме замінить цей документ (§7.3): «Специфікація замінить проведений підсумок рахунку № 1234…». */
  replaces: ImportPlan["replaces"];
  /** Документ не проводитиме (номер проводить інший документ). */
  postingBy: { invoiceId: string; invoiceNumber: string; kind: CarrierDocumentKind } | null;
  discrepancyTypes: Record<string, number>;
  manualConflicts: number;
  controlMismatch: boolean;
  /** Підозрілі рядки підсумків (R4-08) з рішеннями власника. */
  suspectedTotals: ImportPlan["suspectedTotals"];
  rows: PreviewLine[];
  rowErrors: Array<{ sheet: string; rowNumber: number; code: string }>;
  forecastVsActual: ImportPlan["forecastVsActual"];
}

function previewOf(plan: ImportPlan): CheckResult["rows"] {
  const byLine = new Map<number, string[]>();
  for (const d of plan.discrepancies) if (d.lineIndex !== null) byLine.set(d.lineIndex, [...(byLine.get(d.lineIndex) ?? []), d.type]);
  return plan.lines.slice(0, PREVIEW_ROWS).map((l) => ({
    sheet: l.sheet,
    rowNumber: l.rowNumber,
    waybill: l.waybillNorm ?? l.waybillRaw,
    code: l.code,
    orderNumber: l.orderNumber,
    service: l.serviceName,
    chargeType: l.chargeType,
    amount: l.amount,
    currency: l.currency,
    duplicate: l.duplicate,
    discrepancies: byLine.get(l.index) ?? [],
  }));
}

export interface CheckImportInput {
  upload: UploadInput;
  meta: RawImportMeta;
  mapping: RawMapping;
  replace?: { reason: string } | null;
  confirmSeparate?: { reason: string } | null;
  replaceInvoiceId?: string | null;
  parse?: ParseUploadOptions;
  /** Рішення щодо підозрілих рядків підсумків (R4-08); перевіряється `validateTotalDecisions`. */
  totalDecisions?: unknown;
}

export async function checkImport(ctx: Ctx, input: CheckImportInput): Promise<CheckResult | { ok: false; refusal: ImportRefusalView }> {
  requireFinance(ctx, "manage");
  const meta = validateMeta(ctx, input.meta);
  const mapping = validateMapping(input.mapping);
  const r = await parseUpload(input.upload, { ...input.parse, csvDelimiter: mapping.profile.csvDelimiter ?? input.parse?.csvDelimiter ?? null });
  if (!r.ok) return { ok: false, refusal: parseRefusalView(r) };
  const settings = await loadFinanceSettings(ctx.db);
  const plan = await buildImportPlan(ctx.db, {
    parsed: r.parsed,
    meta,
    mapping,
    options: { replace: input.replace ?? null, confirmSeparate: input.confirmSeparate ?? null, totalDecisions: validateTotalDecisions(input.totalDecisions) },
    settings,
    mode: ctx.mode,
    now: ctx.now(),
    replaceInvoiceId: input.replaceInvoiceId ?? null,
  });
  const types: Record<string, number> = {};
  for (const d of plan.discrepancies) types[d.type] = (types[d.type] ?? 0) + 1;
  const after = plan.postingDocAfter;
  return {
    ok: true,
    sha256: r.parsed.sha256,
    refusal: plan.refusal ? planRefusalView(plan.refusal) : null,
    invoiceNumber: plan.invoiceNumber,
    summary: plan.summary,
    replaces: plan.replaces,
    postingBy: !plan.posting && after && after !== "new" ? { invoiceId: after.id, invoiceNumber: after.invoiceNumber, kind: after.documentKind } : null,
    discrepancyTypes: types,
    manualConflicts: plan.manualExpenseIds.length,
    controlMismatch: controlDiffers(plan.controlTotal),
    suspectedTotals: plan.suspectedTotals.slice(0, PREVIEW_ROWS),
    rows: previewOf(plan),
    rowErrors: plan.rowErrors.slice(0, PREVIEW_ROWS).map((e) => ({ sheet: e.sheet, rowNumber: e.rowNumber, code: e.code })),
    forecastVsActual: plan.forecastVsActual.slice(0, PREVIEW_ROWS),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Крок 4 — «Збереження»
// ---------------------------------------------------------------------------------------------------------------

export interface SaveImportInput extends CheckImportInput {
  operationId: string;
  /** SHA-256 з кроку 3 — файл не змінився між перевіркою й збереженням. */
  expectedSha256: string;
  /** «Підтверджую розбіжність із сумою рахунку». */
  confirmTotalMismatch?: boolean;
  /** «Замінити ручну» вартість доставки / мита (типово так). */
  replaceManual?: boolean;
}

export type SaveImportResult =
  | { status: "saved"; invoiceId: string; version: number; lines: number; matched: number; discrepancies: number; posting: boolean; manualReplaced: number; manualKept: number }
  | { status: "duplicate"; invoiceId: string }
  | { status: "refused"; refusal: ImportRefusalView };

const refused = (code: string, params: Record<string, string | number> = {}, invoiceId?: string): SaveImportResult => ({ status: "refused", refusal: { code, params, ...(invoiceId ? { invoiceId } : {}) } });

/** Унікальне порушення PostgreSQL (паралельне збереження того самого файлу / номера). */
function isUniqueViolation(e: unknown): boolean {
  const code = (e as { code?: string; cause?: { code?: string } })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;
  return code === "23505";
}

export async function saveImport(ctx: Ctx, input: SaveImportInput): Promise<SaveImportResult> {
  requireFinance(ctx, "manage");
  if (!UUID_RE.test(input.operationId ?? "")) throw new DomainError("financeShipping.error.operationInvalid", 400);
  const meta = validateMeta(ctx, input.meta);
  const mapping = validateMapping(input.mapping);
  const r = await parseUpload(input.upload, { ...input.parse, csvDelimiter: mapping.profile.csvDelimiter ?? input.parse?.csvDelimiter ?? null });
  if (!r.ok) return { status: "refused", refusal: parseRefusalView(r) };
  if (!/^[0-9a-f]{64}$/.test(input.expectedSha256 ?? "") || r.parsed.sha256 !== input.expectedSha256) return refused("file_changed");
  // Номер для блокування — той самий, що визначить план (поле форми або колонка файлу).
  const sheet = r.parsed.sheets[mapping.sheetIndex];
  const totalDecisions = validateTotalDecisions(input.totalDecisions);
  const fromFile = sheet ? mapRows(sheet, mapping.headerRow, mapping.profile, { documentKind: meta.documentKind, totalDecisions }).invoiceNumberFromFile : null;
  const lockNumber = normalizeInvoiceNumber(meta.invoiceNumber || fromFile || "");
  if (!lockNumber) return refused("invoice_number_required");
  try {
    return await ctx.db.transaction(async (tx) => {
      await lockFinanceImport(tx, meta.carrierCode, meta.accountRef, lockNumber);
      const [already] = await tx.select({ id: carrierInvoices.id }).from(carrierInvoices).where(eq(carrierInvoices.operationId, input.operationId));
      if (already) return { status: "duplicate", invoiceId: already.id } as const;
      const settings = await loadFinanceSettings(tx);
      const now = ctx.now();
      const plan = await buildImportPlan(tx, {
        parsed: r.parsed,
        meta,
        mapping,
        options: { replace: input.replace ?? null, confirmSeparate: input.confirmSeparate ?? null, totalDecisions },
        settings,
        mode: ctx.mode,
        now,
        replaceInvoiceId: input.replaceInvoiceId ?? null,
      });
      if (plan.refusal) {
        const v = planRefusalView(plan.refusal);
        return { status: "refused", refusal: v } as const;
      }
      if (plan.rowErrors.length > 0) return refused("row_errors", { count: plan.rowErrors.length });
      // Рядок без номера, схожий на підсумок, не проводиться мовчки (R4-08): потрібне рішення власника.
      if (plan.summary.suspectedTotals > 0) return refused("suspected_total_unconfirmed", { count: plan.summary.suspectedTotals });
      if (plan.lines.length === 0 && !(meta.documentKind === "invoice" && plan.control && toMinor(plan.control.amount) !== 0n)) return refused("no_lines");
      if (controlDiffers(plan.controlTotal) && !input.confirmTotalMismatch) return refused("total_mismatch_unconfirmed", { mismatch: plan.controlTotal!.mismatch ?? "0.00", currency: plan.controlTotal!.currency });
      const replaceManual = input.replaceManual !== false && plan.manualExpenseIds.length > 0;
      // Блокування: операції ручних витрат (як WP6: FIOP → FINO), потім FINO УСІХ замовлень одним набором — до першої
      // синхронізації (§17.8).
      const manualOrders: string[] = [];
      if (replaceManual) {
        for (const id of plan.manualExpenseIds) await lockFinanceOperation(tx, `expense|${id.toLowerCase()}`);
        const rows = await tx.select({ orderId: financeExpenses.orderId }).from(financeExpenses).where(inArray(financeExpenses.id, plan.manualExpenseIds));
        for (const row of rows) if (row.orderId) manualOrders.push(row.orderId);
      }
      const otherPostingDoc = plan.postingDocAfter && plan.postingDocAfter !== "new" && !plan.postingDocAfter.posting ? plan.postingDocAfter : null;
      const otherOrders = otherPostingDoc ? await orderIdsOfInvoices(tx, [otherPostingDoc.id]) : [];
      const orderIds = [...new Set([...plan.affectedOrderIds, ...manualOrders, ...otherOrders])].sort();
      await lockFinanceOrders(tx, orderIds);

      // 1. Замінена версія й документ, що перестає проводити.
      if (plan.replacedDoc) {
        const done = await tx
          .update(carrierInvoices)
          .set({ status: "replaced", posting: false })
          .where(and(eq(carrierInvoices.id, plan.replacedDoc.id), eq(carrierInvoices.status, "active")))
          .returning({ id: carrierInvoices.id });
        if (done.length === 0) throw new ConflictError();
      }
      if (plan.unpostDoc && plan.unpostDoc.id !== plan.replacedDoc?.id) {
        await tx.update(carrierInvoices).set({ posting: false }).where(eq(carrierInvoices.id, plan.unpostDoc.id));
      }
      for (const d of [plan.replacedDoc, plan.unpostDoc]) {
        if (d && d.posting) await unpostDocumentPeriodEntries(tx, ctx.actor, d.id, { now, reasonCode: d.id === plan.replacedDoc?.id ? "invoice_replaced" : "invoice_superseded" });
      }
      // 2. Документ і рядки.
      const [doc] = await tx
        .insert(carrierInvoices)
        .values({
          storeId: DEFAULT_STORE_ID,
          carrierCode: meta.carrierCode,
          accountRef: meta.accountRef,
          documentKind: meta.documentKind,
          parentInvoiceId: plan.parentDoc?.id ?? null,
          posting: plan.posting,
          invoiceNumber: plan.invoiceNumber,
          invoiceNumberNorm: plan.invoiceNumberNorm,
          invoiceDate: plan.invoiceDate,
          periodFrom: plan.periodFrom,
          periodTo: plan.periodTo,
          currency: plan.currency,
          controlTotal: plan.control?.amount ?? null,
          totals: {
            byCurrency: plan.summary.totalsByCurrency,
            noNumber: { count: plan.summary.noNumber.count, byCurrency: plan.summary.noNumber.byCurrency },
            totalRows: plan.summary.totalRows,
            fileTotals: plan.summary.fileTotalsByCurrency,
            zeroRows: plan.summary.zeroRows,
            controlMismatch: plan.controlTotal?.mismatch ?? null,
            ...(plan.controlTotal?.foreign ? { controlForeign: plan.controlTotal.foreign } : {}),
            // Рішення власника щодо підозрілих рядків підсумків (R4-08) і перевернутий знак кредит-ноти (R4-09) — у
            // підсумках документа (рядок, причина, рішення; без сум і персональних даних).
            ...(plan.suspectedTotals.length > 0 ? { suspectedTotals: plan.suspectedTotals.map((x) => ({ row: x.rowNumber, reason: x.reason, decision: x.decision })) } : {}),
            ...(plan.summary.signFlipped > 0 ? { signFlipped: plan.summary.signFlipped } : {}),
          },
          fileSha256: r.parsed.sha256,
          fileSize: r.parsed.size,
          fileKind: r.parsed.fileKind,
          encoding: r.parsed.encoding,
          delimiter: r.parsed.delimiter,
          status: "active",
          version: plan.replacedDoc ? plan.replacedDoc.version + 1 : 1,
          replacesId: plan.replacedDoc?.id ?? null,
          rowCount: plan.lines.length,
          matchedCount: plan.lines.filter((l) => l.orderId !== null).length,
          discrepancyCount: plan.discrepancies.length,
          operationId: input.operationId,
          importedBy: ctx.actor.id,
          importedAt: now,
        })
        .returning({ id: carrierInvoices.id, version: carrierInvoices.version });
      const invoiceId = doc!.id;
      const lineIds = await insertLines(tx, invoiceId, plan);
      if (plan.childDocIds.length > 0) await tx.update(carrierInvoices).set({ parentInvoiceId: invoiceId }).where(inArray(carrierInvoices.id, plan.childDocIds));
      // 3. Проведення нерозподілених рядків / підсумку (рядки замовлень проводить WP4 нижче).
      if (plan.posting) await postDocumentPeriodEntries(tx, ctx.actor, invoiceId, { now, vatPayer: settings.vatPayer });
      if (otherPostingDoc) {
        await tx.update(carrierInvoices).set({ posting: true }).where(eq(carrierInvoices.id, otherPostingDoc.id));
        await postDocumentPeriodEntries(tx, ctx.actor, otherPostingDoc.id, { now, vatPayer: settings.vatPayer });
      }
      // 4. «Замінити ручну» (анулювання ручної витрати замовлення; у savepoint — закритий місяць лишає розбіжність відкритою).
      const replacedExpenses = new Set<string>();
      if (replaceManual) {
        for (const expenseId of plan.manualExpenseIds) {
          try {
            await voidExpense({ ...ctx, db: tx } as unknown as ServiceContext, { expenseId, reason: "Замінено рядком рахунку перевізника / Replaced by a carrier invoice line" });
            replacedExpenses.add(expenseId);
          } catch {
            // Не вдалося анулювати (закритий місяць, конфлікт): розбіжність manual_cost_exists лишається відкритою.
          }
        }
      }
      // 5. Фінанси замовлень (WP4 проводить `inv:` діючих рядків і сторнує рядки знятих документів).
      if (orderIds.length > 0) await syncOrderFinanceMany(tx, ctx.actor, orderIds, { now });
      // 6. Розбіжності (лише власник; без персональних даних).
      if (plan.replacedDoc) await autoResolveForInvoice(tx, ctx, plan.replacedDoc.id);
      let opened = 0;
      for (const d of plan.discrepancies) {
        const lineId = d.lineIndex !== null ? lineIds[d.lineIndex]! : null;
        const parts = lineId ? [lineId] : d.type === "amount_vs_forecast" ? [invoiceId, d.waybillKey ?? "-"] : d.type === "shipping_loss" ? [invoiceId, d.orderId ?? "-"] : [invoiceId];
        const res = await openDiscrepancy(tx, ctx.actor, {
          type: d.type,
          dedupeKey: discrepancyKey(d.type, ...parts),
          orderId: d.orderId,
          shipmentId: d.shipmentId,
          invoiceLineId: lineId,
          carrierCode: meta.carrierCode,
          details: {
            invoiceId,
            ...(d.amount !== null ? { amount: d.amount } : {}),
            ...(d.currency ? { currency: d.currency } : {}),
            ...(d.waybillKey ? { waybillKey: d.waybillKey } : {}),
            ...(d.otherInvoiceId ? { otherInvoiceId: d.otherInvoiceId } : {}),
            ...(lineId !== null && d.lineIndex !== null ? { rowNumber: plan.lines[d.lineIndex]!.rowNumber } : {}),
          },
          reopen: true,
        });
        opened++;
        const resolution =
          d.type === "invoice_total_mismatch" ? "confirmed" : d.type === "manual_cost_exists" && d.expenseIds?.length && d.expenseIds.every((x) => replacedExpenses.has(x)) ? "replaced_manual" : null;
        if (resolution) await resolveDiscrepancy({ db: tx, actor: ctx.actor }, { id: res.id, status: "resolved", resolutionCode: resolution, note: null });
      }
      if (plan.similarDoc) {
        const res = await openDiscrepancy(tx, ctx.actor, {
          type: "similar_document",
          dedupeKey: discrepancyKey("similar_document", invoiceId, plan.similarDoc.id),
          carrierCode: meta.carrierCode,
          details: { invoiceId, otherInvoiceId: plan.similarDoc.id },
        });
        await resolveDiscrepancy({ db: tx, actor: ctx.actor }, { id: res.id, status: "resolved", resolutionCode: "confirmed", note: input.confirmSeparate?.reason ?? null });
      }
      // 7. Історія змін і журнал дій.
      const matched = plan.lines.filter((l) => l.orderId !== null).length;
      await writeFinanceChange(tx, ctx.actor, {
        entityType: "carrier_invoice",
        entityId: invoiceId,
        action: plan.replacedDoc ? "replace" : "create",
        before: plan.replacedDoc ? { status: "active", version: plan.replacedDoc.version } : null,
        after: {
          carrierCode: meta.carrierCode,
          invoiceNumber: plan.invoiceNumberNorm.replace(/\s/g, "").slice(0, 64),
          documentKind: meta.documentKind,
          status: "active",
          version: doc!.version,
          rows: plan.lines.length,
          matched,
          discrepancies: opened,
          currency: plan.currency,
          controlTotal: plan.controlTotal?.amount ?? null,
          replacesId: plan.replacedDoc?.id ?? null,
        },
        reason: input.replace?.reason ?? input.confirmSeparate?.reason ?? null,
      });
      await writeAudit(tx, ctx.actor, plan.replacedDoc ? "finance.invoice_replaced" : "finance.invoice_imported", { type: "carrier_invoice", id: invoiceId }, { invoiceId, lines: plan.lines.length, matched });
      return {
        status: "saved",
        invoiceId,
        version: doc!.version,
        lines: plan.lines.length,
        matched,
        discrepancies: opened,
        posting: plan.posting,
        manualReplaced: replacedExpenses.size,
        manualKept: plan.manualExpenseIds.length - replacedExpenses.size,
      } as const;
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      const [dup] = await ctx.db.select({ id: carrierInvoices.id }).from(carrierInvoices).where(eq(carrierInvoices.operationId, input.operationId));
      if (dup) return { status: "duplicate", invoiceId: dup.id };
      const [same] = await ctx.db
        .select({ id: carrierInvoices.id, number: carrierInvoices.invoiceNumber, at: carrierInvoices.importedAt })
        .from(carrierInvoices)
        .where(and(eq(carrierInvoices.carrierCode, meta.carrierCode), eq(carrierInvoices.fileSha256, r.parsed.sha256), eq(carrierInvoices.status, "active")));
      if (same) return refused("same_file", { number: same.number, at: same.at.toISOString() }, same.id);
      return refused("concurrent_save");
    }
    throw e;
  }
}

async function insertLines(tx: Tx, invoiceId: string, plan: ImportPlan): Promise<string[]> {
  const rows = [
    ...plan.lines.map((l) => ({
      invoiceId,
      sheet: l.sheet,
      rowNumber: l.rowNumber,
      waybillRaw: l.waybillRaw,
      waybillNorm: l.waybillNorm,
      numberClass: l.numberClass,
      lineKind: l.lineKind,
      serviceName: l.serviceName,
      chargeType: l.chargeType,
      chargeDate: l.chargeDate,
      amount: l.amount,
      amountExclVat: l.amountExclVat,
      vatAmount: l.vatAmount,
      currency: l.currency,
      billedWeightGrams: l.billedWeightGrams,
      shipmentId: l.shipmentId,
      externalWaybillId: l.externalWaybillId,
      orderId: l.orderId,
      matchStatus: l.orderId !== null ? "matched" : l.code === "ambiguous_match" ? "ambiguous" : l.code === "invalid_number" ? "invalid" : "unmatched",
      matchVersion: 1,
      flags: [l.code, ...(l.duplicate ? ["duplicate_in_file"] : [])],
    })),
    ...plan.totalLines.map((l) => ({
      invoiceId,
      sheet: l.sheet,
      rowNumber: l.rowNumber,
      waybillRaw: null,
      waybillNorm: null,
      numberClass: null,
      lineKind: "total" as const,
      serviceName: l.serviceName,
      chargeType: l.chargeType,
      chargeDate: l.chargeDate,
      amount: l.amount,
      amountExclVat: null,
      vatAmount: null,
      currency: l.currency,
      billedWeightGrams: null,
      shipmentId: null,
      externalWaybillId: null,
      orderId: null,
      matchStatus: "ignored",
      matchVersion: 1,
      flags: ["total"],
    })),
  ];
  const ids: string[] = [];
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500) as Array<typeof carrierInvoiceLines.$inferInsert>;
    const out = await tx.insert(carrierInvoiceLines).values(chunk).returning({ id: carrierInvoiceLines.id });
    ids.push(...out.map((o) => o.id));
  }
  // Повертаємо id лише рядків плану (у тому самому порядку; підсумкові — після них).
  return ids.slice(0, plan.lines.length);
}

/** Розбіжності документа, що замінено / анульовано: умова зникла → `auto_resolved`. */
export async function autoResolveForInvoice(tx: Tx, ctx: Pick<ServiceContext, "actor">, invoiceId: string): Promise<number> {
  const rows = await tx
    .select({ key: financeDiscrepancies.dedupeKey })
    .from(financeDiscrepancies)
    .where(and(eq(financeDiscrepancies.storeId, DEFAULT_STORE_ID), eq(financeDiscrepancies.status, "open"), sql`${financeDiscrepancies.details} ->> 'invoiceId' = ${invoiceId}`));
  let n = 0;
  for (const r of rows) n += (await autoResolveDiscrepancy(tx, ctx.actor, r.key)).resolved;
  return n;
}

/** Для сторінки: перевізники імпорту (Нова пошта; у демо — ще тестовий). */
export { carrierOptionsFor };

/** Чи змінився номер групи (для повідомлень: кредит-нота має власну групу `CN:`). */
export const invoiceBaseNumber = baseNumberNorm;

/** Контрольна сума для відображення (мінорні одиниці не показуємо). */
export function isNonZero(amount: string | null): boolean {
  return amount !== null && toMinor(amount) !== 0n;
}
