/**
 * Етап 6, WP5: золотий випадок G9 (docs/stage6-design.md §20.1) — ЧЕРЕЗ СПРАВЖНІ сервіси імпорту (checkImport /
 * saveImport, CSV у Worker-і) і справжній WP4 (syncOrderFinance), порівняно з незалежною моделлю WP12a
 * (tests/stage6/reference/model/invoice-import.ts `saveImport` + `postOrder`): підвипадки (а)–(л), повтор тих самих
 * байтів, той самий номер і вид з іншими байтами, заміна версії, кредит-нота, підсумок → специфікація, схожий документ.
 * Порівнюються числа, стани, типи розбіжностей і формат ключів (ключі моделі ілюстративні — порівняння за кортежем
 * (категорія, сума, валюта, recognized_on, fx_on)). Дані — вигадані документи моделі.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { carrierInvoiceLines, carrierInvoices, financeDiscrepancies, financeEntries, financeExpenses } from "~/db/schema";
import { createExpense } from "~/modules/expenses/expenses.server";
import { checkImport } from "~/modules/finance-import/import.server";
import {
  emptyImportLedger,
  orderInvoiceLines,
  postOrder,
  saveImport as modelSaveImport,
  previewImport as modelPreview,
  activeEntries,
  type ImportContext,
  type RefImportLedger,
} from "../reference/model";
import {
  G9_CANDIDATES,
  G9_DOC_1234_SPEC,
  G9_DOC_1234_TOTAL,
  G9_DOC_1235,
  G9_DOC_CREDIT,
  G9_DOC_DUPLICATE,
  G9_DOC_FILE,
  G9_DOC_FILE_AGAIN,
  G9_DOC_FILE_V2,
  G9_EXPECTED,
  G9_ORDER_A,
  G9_ORDER_INFO,
} from "../reference/golden/shipping";
import { G9_RATES } from "../reference/golden/rates";
import type { TestEnv } from "../../helpers";
import { activeEntriesWhere, checkInputOf, createShipOrder, csvOfDocument, ctxAt, entriesWhere, importDocument, insertRefRates, openImportEnv, tuple, type ShipOrder } from "./helpers";

const T_PAID = "2026-10-05T07:00:00Z";
const T_HANDOVER = "2026-10-05T12:00:00Z";

let env: TestEnv;
const orders = new Map<string, ShipOrder>();
const modelCtx: ImportContext = { candidates: G9_CANDIDATES, orders: G9_ORDER_INFO, fx: { rates: G9_RATES } };
let model: RefImportLedger = emptyImportLedger();
const docIds = new Map<string, string>();

const nameOfOrder = (id: string | null) => (id ? ([...orders.entries()].find(([, o]) => o.orderId === id)?.[0] ?? id) : null);
const modelDiscTypes = (types: readonly string[]) => [...types].sort();

beforeAll(async () => {
  env = await openImportEnv();
  await insertRefRates(env.handle.db, G9_RATES);
  const db = env.handle.db;
  const mk = async (name: string, spec: Parameters<typeof createShipOrder>[1]) => orders.set(name, await createShipOrder(db, spec));
  // Кандидати G9_CANDIDATES: накладні застосунку (заморожений прогноз — «розрахунок перевізника» на дату визнання).
  await mk("o-a", { placedAt: T_PAID, handedOverAt: T_HANDOVER, products: "117.00", shippingPaid: "12.00", waybills: [{ number: "20450000000011", weightGrams: 1200, estimate: "520.00" }] });
  await mk("o-b", { placedAt: T_PAID, handedOverAt: T_HANDOVER, shippingPaid: "10.00", waybills: [{ number: "20450000000012", weightGrams: 1500, estimate: "500.00" }] });
  await mk("o-d", { placedAt: T_PAID, handedOverAt: null, waybills: [{ number: "20450000000013", cancelled: true }] });
  await mk("o-e", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000014", weightGrams: 2000, estimate: "400.00" }] });
  await mk("o-f", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000021", estimate: "700.00" }] });
  await mk("o-g", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000022", estimate: "640.00" }] });
  await mk("o-h", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000023", estimate: "650.00" }] });
  // (л) ручна вартість мита замовлення o-e (WP6, як власник на картці).
  await createExpense(ctxAt(env, "2026-10-06T09:00:00Z"), {
    operationId: crypto.randomUUID(),
    category: "duties_paid",
    amount: "100.00",
    currency: "UAH",
    dateMode: "single",
    expenseDate: "2026-10-06",
    order: orders.get("o-e")!.orderNumber,
    description: "",
    channel: "",
    gateway: "",
    carrierCode: "",
    partnerId: "",
    periodFrom: "",
    periodTo: "",
    returnId: "",
    document: "",
    coverage: null,
    separateReason: "",
  });
}, 120_000);
afterAll(async () => {
  await env?.close();
});

async function linesOf(invoiceId: string) {
  return env.handle.db.select().from(carrierInvoiceLines).where(eq(carrierInvoiceLines.invoiceId, invoiceId));
}
async function discOf(invoiceId: string) {
  const rows = await env.handle.db.select().from(financeDiscrepancies);
  return rows.filter((d) => (d.details as { invoiceId?: string }).invoiceId === invoiceId);
}
async function periodEntries() {
  return entriesWhere(env.handle.db, and(eq(financeEntries.sourceType, "invoice_line"), isNull(financeEntries.orderId))!);
}

describe("G9 (г) duplicate inside one file — step 3 on an empty register", () => {
  it("counts the in-file duplicate exactly like the model (2 lines, 1 duplicate)", async () => {
    const r = await checkImport(ctxAt(env, "2026-11-11T09:00:00Z"), checkInputOf({ doc: G9_DOC_DUPLICATE }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const m = modelPreview(emptyImportLedger(), G9_DOC_DUPLICATE, modelCtx);
    expect(r.summary.lines).toBe(G9_EXPECTED.duplicateFile.lines);
    expect(r.summary.duplicates).toBe(G9_EXPECTED.duplicateFile.duplicates);
    expect(r.summary.duplicates).toBe(m.summary.duplicates);
    expect(r.rows.filter((x) => x.duplicate).map((x) => x.rowNumber)).toEqual([3]);
  });
});

describe("G9 invoice № 7001 (а)–(л)", () => {
  it("step 3 = model summary; save posts unallocated lines and order lines; discrepancies = model types", async () => {
    const ctx = ctxAt(env, G9_DOC_FILE.importedAt);
    const { check, save } = await importDocument(ctx, { doc: G9_DOC_FILE });
    const m = modelSaveImport(model, G9_DOC_FILE, modelCtx);
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    model = m.ledger;
    // Крок 3 — ті самі лічильники, що модель і §20.1.
    const exp = G9_EXPECTED.file.summary;
    expect(check.summary).toMatchObject({
      lines: exp.lines,
      matched: exp.matched,
      unmatched: exp.unmatched,
      ambiguous: exp.ambiguous,
      errors: exp.errors,
      duplicates: exp.duplicates,
      discrepancies: exp.discrepancies,
      noNumber: { count: exp.noNumber.count, amount: exp.noNumber.amount },
      totalRows: exp.totalRows,
      totalsByCurrency: exp.totalsByCurrency,
      posting: exp.posting,
      controlTotal: { amount: exp.controlTotal.amount, lines: exp.controlTotal.lines, mismatch: exp.controlTotal.mismatch, currency: "UAH" },
      replaces: null,
    });
    for (const k of ["lines", "matched", "unmatched", "ambiguous", "errors", "duplicates", "discrepancies", "totalRows", "posting"] as const) expect(check.summary[k], k).toBe(m.summary[k]);
    expect(save.status).toBe("saved");
    if (save.status !== "saved") return;
    docIds.set(G9_DOC_FILE.id, save.invoiceId);
    // Розбіжності — типи як у моделі; (б) +200,00; (й) +215,00.
    const disc = await discOf(save.invoiceId);
    expect(modelDiscTypes(disc.map((d) => d.type))).toEqual(modelDiscTypes(m.discrepancies.map((d) => d.type)));
    expect(modelDiscTypes(disc.map((d) => d.type))).toEqual([...G9_EXPECTED.file.discrepancyTypes].sort());
    const avf = disc.find((d) => d.type === "amount_vs_forecast")!;
    expect((avf.details as { amount: string }).amount).toBe(G9_EXPECTED.file.amountVsForecast.amount);
    expect(avf.orderId).toBe(orders.get("o-b")!.orderId);
    const loss = disc.find((d) => d.type === "shipping_loss")!;
    expect((loss.details as { amount: string }).amount).toBe(G9_EXPECTED.file.shippingLoss.amount);
    expect(nameOfOrder(loss.orderId)).toBe(G9_EXPECTED.file.shippingLoss.orderId);
    // (л) ручне мито замінено («Замінити ручну», типово так): витрата анульована, розбіжність — replaced_manual.
    const manual = disc.find((d) => d.type === "manual_cost_exists")!;
    expect(manual.resolutionCode).toBe("replaced_manual");
    const [exp1] = await env.handle.db.select().from(financeExpenses).where(eq(financeExpenses.orderId, orders.get("o-e")!.orderId));
    expect(exp1!.status).toBe("voided");
    // (в), (д), (є), (к) — нерозподілені записи датою рахунку (R4), ключі inv:<lineId>:m1.
    const lines = await linesOf(save.invoiceId);
    const period = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.sourceType, "invoice_line"), isNull(financeEntries.orderId))!);
    const want = G9_EXPECTED.file.unallocated.map((u) => tuple({ ...u, currency: "UAH" })).sort();
    expect(period.map(tuple).sort()).toEqual(want);
    expect(model.entries.filter((e) => e.reversesKey === null).map((e) => tuple(e)).sort()).toEqual(want);
    for (const e of period) {
      const line = lines.find((l) => l.id === e.sourceId)!;
      expect(e.idempotencyKey).toBe(`inv:${line.id}:m1`);
      expect(G9_EXPECTED.file.unallocated.map((u) => u.row)).toContain(line.rowNumber);
    }
    // Рядки замовлень = orderLines моделі (замовлення, тип, сума).
    const appOrderLines = lines.filter((l) => l.orderId).map((l) => `${nameOfOrder(l.orderId)}|${l.chargeType}|${l.amount}`).sort();
    expect(appOrderLines).toEqual(G9_EXPECTED.file.orderLines.map((x) => `${x.orderId}|${x.chargeType}|${x.amount}`).sort());
    expect(appOrderLines).toEqual(model.orderLines.map((x) => `${x.orderId}|${x.chargeType}|${x.amount}`).sort());
    // (е) нормалізація номера з пробілами; (є) пошкоджене число; (д) скасоване; (ж) «Разом» — лише звірка.
    expect(lines.find((l) => l.rowNumber === 6)!.waybillNorm).toBe(G9_EXPECTED.f.norm);
    expect(lines.find((l) => l.rowNumber === 7)!.matchStatus).toBe("invalid");
    expect(lines.find((l) => l.rowNumber === 5)!.flags).toContain("shipment_cancelled");
    expect(lines.find((l) => l.rowNumber === 10)!.lineKind).toBe("total");
    // (ї) вага 2 500 г при 2 000 г.
    expect(disc.find((d) => d.type === "weight_mismatch")!.orderId).toBe(orders.get("o-e")!.orderId);
    // WP4 провів рядки замовлень: o-a — перше фактичне значення накладної (R3: дата визнання, курс дати послуги).
    const oa = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, orders.get("o-a")!.orderId), eq(financeEntries.category, "shipping_cost"))!);
    expect(oa.map(tuple)).toEqual(["shipping_cost|-540.00|UAH|2026-10-05|2026-11-10"]);
    expect(oa[0]!.isLateCompletion).toBe(true);
  });

  it("the same bytes again → refusal «already imported» (§7.6 а)", async () => {
    const ctx = ctxAt(env, G9_DOC_FILE_AGAIN.importedAt);
    const r = await checkImport(ctx, checkInputOf({ doc: G9_DOC_FILE_AGAIN }));
    const m = modelSaveImport(model, G9_DOC_FILE_AGAIN, modelCtx);
    expect(m.ok).toBe(false);
    expect(r.ok && r.refusal?.code).toBe("same_file");
    if (r.ok) expect(r.refusal?.invoiceId).toBe(docIds.get(G9_EXPECTED.sameBytes.existingDocumentId));
    const { save } = await importDocument(ctx, { doc: G9_DOC_FILE_AGAIN });
    expect(save.status).toBe("refused");
    if (save.status === "refused") expect(save.refusal.code).toBe("same_file");
  });

  it("same number and kind, other bytes → refusal without «Replace» (§7.6 б)", async () => {
    const ctx = ctxAt(env, G9_DOC_FILE_V2.importedAt);
    const r = await checkImport(ctx, checkInputOf({ doc: G9_DOC_FILE_V2 }));
    const m = modelSaveImport(model, G9_DOC_FILE_V2, modelCtx);
    expect(m.ok).toBe(false);
    if (!m.ok) expect(m.error).toBe(G9_EXPECTED.sameNumberOtherBytes.error);
    expect(r.ok && r.refusal?.code).toBe("same_number_kind.invoice");
    if (r.ok) expect(r.refusal?.invoiceId).toBe(docIds.get(G9_EXPECTED.sameNumberOtherBytes.existingDocumentId));
  });

  it("(з) credit note −20,00 → R2 credit on the order at its service date", async () => {
    const ctx = ctxAt(env, G9_DOC_CREDIT.importedAt);
    const { save } = await importDocument(ctx, { doc: G9_DOC_CREDIT });
    const m = modelSaveImport(model, G9_DOC_CREDIT, modelCtx);
    expect(m.ok).toBe(true);
    if (m.ok) model = m.ledger;
    expect(save.status).toBe("saved");
    if (save.status !== "saved") return;
    docIds.set(G9_DOC_CREDIT.id, save.invoiceId);
    const [doc] = await env.handle.db.select().from(carrierInvoices).where(eq(carrierInvoices.id, save.invoiceId));
    expect(doc!.posting).toBe(true);
    expect(doc!.parentInvoiceId).toBe(docIds.get(G9_DOC_FILE.id));
    const oa = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, orders.get("o-a")!.orderId), eq(financeEntries.category, "shipping_cost"))!);
    expect(oa.map(tuple).sort()).toEqual(["shipping_cost|-540.00|UAH|2026-10-05|2026-11-10", "shipping_cost|20.00|UAH|2026-11-20|2026-11-20"].sort());
  });

  it("replacement (reason) → only the new version's entries stay active; the old ones are reversed at their own date and rate", async () => {
    const ctx = ctxAt(env, G9_DOC_FILE_V2.importedAt);
    const { save } = await importDocument(ctx, { doc: G9_DOC_FILE_V2 }, { replace: { reason: "Перевізник виправив рядок (а)" }, confirmTotalMismatch: false });
    const m = modelSaveImport(model, G9_DOC_FILE_V2, modelCtx, { replace: { reason: "Перевізник виправив рядок (а)" } });
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    model = m.ledger;
    expect(save.status).toBe("saved");
    if (save.status !== "saved") return;
    docIds.set(G9_DOC_FILE_V2.id, save.invoiceId);
    expect(save.version).toBe(G9_EXPECTED.replacement.version);
    const [old] = await env.handle.db.select().from(carrierInvoices).where(eq(carrierInvoices.id, docIds.get(G9_DOC_FILE.id)!));
    expect(old!.status).toBe(G9_EXPECTED.replacement.oldStatus);
    // Нерозподілені записи старої версії — сторно (+300, +350, +50, +40); діючі — лише нової версії.
    const all = await periodEntries();
    const reversals = all.filter((e) => e.reversesEntryId !== null && e.recognizedOn === "2026-11-10").map((e) => e.amount);
    expect([...reversals].sort()).toEqual([...G9_EXPECTED.replacement.reversedUnallocated].sort());
    const active = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.sourceType, "invoice_line"), isNull(financeEntries.orderId))!);
    const activeDocs = new Set(active.map((e) => (e.details as { invoiceId?: string }).invoiceId));
    expect([...activeDocs]).toEqual([save.invoiceId]);
    expect(active.map(tuple).sort()).toEqual(activeEntries(model.entries).map((e) => tuple(e)).sort());
    // o-a: −530,00 (R2, нова версія) і +20,00 (кредит-нота); −540,00 сторновано датою й курсом оригіналу.
    const oaId = orders.get("o-a")!.orderId;
    const oa = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, oaId), eq(financeEntries.category, "shipping_cost"))!);
    expect(oa.map(tuple).sort()).toEqual(G9_EXPECTED.replacement.orderA.map((x) => tuple({ ...x, currency: "UAH" })).sort());
    const allOa = await entriesWhere(env.handle.db, and(eq(financeEntries.orderId, oaId), eq(financeEntries.category, "shipping_cost"))!);
    const orig = allOa.find((e) => e.amount === G9_EXPECTED.replacement.orderAReversed.amount)!;
    expect(orig.recognizedOn).toBe(G9_EXPECTED.replacement.orderAReversed.recognizedOn);
    expect(orig.fxOn).toBe(G9_EXPECTED.replacement.orderAReversed.fxOn);
    expect(orig.isLateCompletion).toBe(G9_EXPECTED.replacement.orderAReversed.isLateCompletion);
    const rev = allOa.find((e) => e.reversesEntryId === orig.id)!;
    expect(rev.amount).toBe(G9_EXPECTED.replacement.orderAReversed.reversal);
    expect(rev.fxOn).toBe(orig.fxOn);
    // Паритет з моделлю postOrder (лише складник доставки; рядки рахунку — з реєстру моделі).
    const ref = postOrder({ ...G9_ORDER_A, invoiceLines: orderInvoiceLines(model, "o-a") }, "2026-11-30T12:00:00Z");
    const refShip = activeEntries(ref.entries).filter((e) => e.category === "shipping_cost").map((e) => tuple(e)).sort();
    expect(oa.map(tuple).sort()).toEqual(refShip);
    // Відкриті розбіжності старої версії — розв'язані автоматично (умова зникла).
    const oldOpen = (await discOf(docIds.get(G9_DOC_FILE.id)!)).filter((d) => d.status === "open");
    expect(oldOpen).toEqual([]);
  });
});

describe("G9 (и) total-only invoice № 1234 → specification", () => {
  it("total-only posts one shipping_unallocated −2 000,00 dated by the invoice", async () => {
    const ctx = ctxAt(env, G9_DOC_1234_TOTAL.importedAt);
    const csv = "Номер ЕН;Послуга;Сума;Валюта;Дата послуги;Вага, кг\n"; // лише заголовок: підсумок — «Сума за рахунком»
    const { save } = await importDocument(ctx, { doc: G9_DOC_1234_TOTAL, csv });
    const m = modelSaveImport(model, G9_DOC_1234_TOTAL, modelCtx);
    expect(m.ok).toBe(true);
    if (m.ok) model = m.ledger;
    expect(save.status).toBe("saved");
    if (save.status !== "saved") return;
    docIds.set(G9_DOC_1234_TOTAL.id, save.invoiceId);
    const active = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.sourceType, "invoice_line"), eq(financeEntries.sourceId, save.invoiceId))!);
    expect(active.map(tuple)).toEqual([tuple({ ...G9_EXPECTED.totalThenSpec.totalEntry, currency: "UAH" })]);
    expect(active[0]!.idempotencyKey).toBe(`inv:${save.invoiceId}:m1:total`);
  });

  it("specification « 12 34 » (normalised to 1234) reverses the total and posts its lines; total mismatch 10,00 needs confirmation", async () => {
    const ctx = ctxAt(env, G9_DOC_1234_SPEC.importedAt);
    const check = await checkImport(ctx, checkInputOf({ doc: G9_DOC_1234_SPEC }));
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    const exp = G9_EXPECTED.totalThenSpec;
    expect(check.replaces).toMatchObject({ invoiceId: docIds.get(exp.replaces.documentId), reversedCost: exp.replaces.reversedCost, newCost: exp.replaces.newCost, lines: exp.replaces.lines });
    expect(check.summary.controlTotal).toMatchObject(exp.controlTotal);
    // Без «Підтверджую розбіжність із сумою рахунку» — відмова.
    const { save: refused } = await importDocument(ctx, { doc: G9_DOC_1234_SPEC });
    expect(refused.status).toBe("refused");
    if (refused.status === "refused") expect(refused.refusal.code).toBe("total_mismatch_unconfirmed");
    const { save } = await importDocument(ctx, { doc: G9_DOC_1234_SPEC }, { confirmTotalMismatch: true });
    const m = modelSaveImport(model, G9_DOC_1234_SPEC, modelCtx);
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    model = m.ledger;
    expect(save.status).toBe("saved");
    if (save.status !== "saved") return;
    docIds.set(G9_DOC_1234_SPEC.id, save.invoiceId);
    expect(m.summary.replaces).toMatchObject({ reversedCost: exp.replaces.reversedCost, newCost: exp.replaces.newCost, lines: exp.replaces.lines });
    const [spec] = await env.handle.db.select().from(carrierInvoices).where(eq(carrierInvoices.id, save.invoiceId));
    expect(spec!.invoiceNumberNorm).toBe(exp.numberNorm);
    expect(spec!.posting).toBe(true);
    expect(spec!.parentInvoiceId).toBe(docIds.get(G9_DOC_1234_TOTAL.id));
    const [inv] = await env.handle.db.select().from(carrierInvoices).where(eq(carrierInvoices.id, docIds.get(G9_DOC_1234_TOTAL.id)!));
    expect(inv!.posting).toBe(false);
    const totalAll = await entriesWhere(env.handle.db, and(eq(financeEntries.sourceType, "invoice_line"), eq(financeEntries.sourceId, inv!.id))!);
    const rev = totalAll.find((e) => e.reversesEntryId !== null)!;
    expect({ amount: rev.amount, recognizedOn: rev.recognizedOn, fxOn: rev.fxOn }).toEqual(exp.reversal);
    const disc = await discOf(save.invoiceId);
    const mismatch = disc.find((d) => d.type === "invoice_total_mismatch")!;
    expect((mismatch.details as { amount: string }).amount).toBe(exp.controlTotal.mismatch);
    expect(mismatch.resolutionCode).toBe("confirmed");
    expect(modelDiscTypes(disc.map((d) => d.type))).toEqual(modelDiscTypes(m.discrepancies.map((d) => d.type)));
    // Рядки специфікації — на замовлення f/g/h (WP4 проводить).
    const lines = await linesOf(save.invoiceId);
    expect(lines.map((l) => `${nameOfOrder(l.orderId)}|${l.amount}`).sort()).toEqual(["o-f|700.00", "o-g|640.00", "o-h|650.00"]);
    const orderEntries = await activeEntriesWhere(env.handle.db, and(inArray(financeEntries.orderId, ["o-f", "o-g", "o-h"].map((n) => orders.get(n)!.orderId)), eq(financeEntries.category, "shipping_cost"))!);
    expect(orderEntries.map((e) => e.amount).sort()).toEqual(["-640.00", "-650.00", "-700.00"]);
  });
});

describe("G9 (і) the same lines under another number", () => {
  it("similar_document blocks saving; «confirm as separate» (reason) saves with possible_double_billing ×3", async () => {
    const ctx = ctxAt(env, G9_DOC_1235.importedAt);
    // Інший файл (інші байти, той самий набір рядків): порожній рядок наприкінці пропускається розбором.
    const csv = `${csvOfDocument(G9_DOC_1235)}\n`;
    const r = await checkImport(ctx, checkInputOf({ doc: G9_DOC_1235, csv }));
    const m0 = modelSaveImport(model, G9_DOC_1235, modelCtx);
    expect(m0.ok).toBe(false);
    if (!m0.ok) expect(m0.error).toBe(G9_EXPECTED.similar.error);
    expect(r.ok && r.refusal?.code).toBe("similar_document");
    if (r.ok) expect(r.refusal?.invoiceId).toBe(docIds.get(G9_EXPECTED.similar.existingDocumentId));
    const { save } = await importDocument(ctx, { doc: G9_DOC_1235, csv }, { confirmSeparate: { reason: "Окремий документ перевізника" } });
    const m = modelSaveImport(model, G9_DOC_1235, modelCtx, { confirmSeparate: { reason: "Окремий документ перевізника" } });
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    model = m.ledger;
    expect(save.status).toBe("saved");
    if (save.status !== "saved") return;
    const disc = await discOf(save.invoiceId);
    expect(disc.filter((d) => d.type === "possible_double_billing")).toHaveLength(G9_EXPECTED.similar.doubleBilling);
    // Модель: ті самі типи розбіжностей (без власного similar_document — у застосунку він записаний як «підтверджено»).
    const appOpenTypes = disc.filter((d) => d.type !== "similar_document").map((d) => d.type);
    expect(modelDiscTypes(appOpenTypes)).toEqual(modelDiscTypes(m.discrepancies.map((d) => d.type)));
    const sim = disc.find((d) => d.type === "similar_document")!;
    expect(sim.status).toBe("resolved");
    expect(sim.resolutionCode).toBe("confirmed");
  });
});

describe("G9 CSV source", () => {
  it("the test CSV is built from the model documents (fictional format from the §7.3 dictionary)", () => {
    const csv = csvOfDocument(G9_DOC_FILE);
    expect(csv.split("\n")[0]).toBe("Номер ЕН;Послуга;Сума;Валюта;Дата послуги;Вага, кг");
    expect(csv).toContain("2.0451E+13;Доставка;50,00;UAH;;");
    expect(csv).toContain(" 2045 0000 0000 14 ;Доставка;410,00;UAH;;2,5");
  });
});
