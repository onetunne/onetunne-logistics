/**
 * Етап 6, крок S5 (пакет P2): регресії незалежного фінального огляду — СПРАВЖНІ сервіси імпорту (checkImport /
 * saveImport) і справжній WP4 (syncOrderFinance) на PGlite. Дані вигадані.
 * - R4-08: «Разом:» / «Всього до сплати» не проводяться як витрата без номера (рахунок 500,00 → проведено 500,00, а
 *   не 1 000,00); рядок без номера, що дорівнює Σ рядків, блокує збереження до рішення власника;
 * - R4-09: кредит-нота з додатною сумою зменшує вартість доставки (520 − 52 = 468), запис — датою кредит-ноти (R2);
 * - R4-11: «Сума за рахунком» в іншій валюті, ніж рядки, — розбіжність (не «сума збігається»);
 * - R4-12: «суми без ПДВ» без колонки ПДВ — помилки рядків, збереження заблоковано.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { carrierInvoiceLines, carrierInvoices, financeEntries } from "~/db/schema";
import { checkImport, saveImport, type CheckImportInput } from "~/modules/finance-import/import.server";
import { carrierImportProfileSchema } from "~/modules/finance-import/profile";
import { G9_RATES } from "../reference/golden/rates";
import type { RefCarrierDocument } from "../reference/model";
import type { TestEnv } from "../../helpers";
import { activeEntriesWhere, createShipOrder, ctxAt, importDocument, insertRefRates, openImportEnv, TEST_PROFILE } from "./helpers";

const AT = "2026-11-11T09:00:00Z";
const HEADER = "Номер ЕН;Послуга;Сума;Валюта;Дата послуги;Вага, кг";

let env: TestEnv;
const ctx = () => ctxAt(env, AT);

function input(csv: string, invoiceNumber: string, extra: Partial<CheckImportInput> & { controlTotal?: string; controlCurrency?: string; documentKind?: string } = {}): CheckImportInput {
  const { controlTotal, controlCurrency, documentKind, ...rest } = extra;
  return {
    upload: { kind: "text", text: csv },
    meta: { carrierCode: "nova_post", accountRef: "", documentKind: documentKind ?? "invoice", invoiceNumber, invoiceDate: "2026-10-31", controlTotal: controlTotal ?? "", controlCurrency: controlCurrency ?? "" },
    mapping: { sheetIndex: 0, headerRow: 1, profile: TEST_PROFILE },
    ...rest,
  };
}

async function save(i: CheckImportInput, extra: { confirmTotalMismatch?: boolean } = {}) {
  const check = await checkImport(ctx(), i);
  if (!check.ok) throw new Error(`check refused: ${check.refusal.code}`);
  const res = await saveImport(ctx(), { ...i, operationId: randomUUID(), expectedSha256: check.sha256, ...extra });
  return { check, res };
}

/** Діючі записи рахунку: замовлення (`inv:` рядків) і періоду (рядки документа без замовлення). */
async function postedOf(invoiceId: string) {
  const lines = await env.handle.db.select({ id: carrierInvoiceLines.id }).from(carrierInvoiceLines).where(eq(carrierInvoiceLines.invoiceId, invoiceId));
  const ids = lines.map((l) => l.id);
  if (ids.length === 0) return [];
  const rows = await activeEntriesWhere(env.handle.db, inArray(financeEntries.sourceId, ids));
  const order = (await Promise.all(ids.map((id) => activeEntriesWhere(env.handle.db, like(financeEntries.idempotencyKey, `inv:${id}:%`))))).flat();
  const all = new Map([...rows, ...order].map((e) => [e.id, e]));
  return [...all.values()].map((e) => [e.category, e.amount, e.currency.trim()]).sort();
}

beforeAll(async () => {
  env = await openImportEnv();
  await insertRefRates(env.handle.db, G9_RATES);
}, 120_000);
afterAll(async () => {
  await env?.close();
});

describe("R4-08: total rows are never posted as a cost", () => {
  it("reviewer scenario: «Разом:» and «Всього до сплати» → one shipping_cost −500,00 (not +500 unallocated); the rows are stored as line_kind total", async () => {
    await createShipOrder(env.handle.db, { placedAt: "2026-10-05T07:00:00Z", handedOverAt: "2026-10-05T12:00:00Z", waybills: [{ number: "20450000009402", weightGrams: 1000, estimate: "500.00" }] });
    const csv = `${HEADER}\n20450000009402;Доставка;500,00;UAH;06.10.2026;\n;Разом:;500,00;UAH;;\n;Всього до сплати;500,00;UAH;;\n`;
    const { check, res } = await save(input(csv, "S5-T1"));
    expect(check.summary).toMatchObject({ lines: 1, matched: 1, noNumber: { count: 0 }, totalRows: 2, totalsByCurrency: { UAH: "500.00" }, suspectedTotals: 0 });
    expect(res.status).toBe("saved");
    if (res.status !== "saved") return;
    expect(await postedOf(res.invoiceId)).toEqual([["shipping_cost", "-500.00", "UAH"]]);
    const stored = await env.handle.db.select({ kind: carrierInvoiceLines.lineKind, row: carrierInvoiceLines.rowNumber }).from(carrierInvoiceLines).where(eq(carrierInvoiceLines.invoiceId, res.invoiceId));
    expect(stored.map((l) => [l.row, l.kind]).sort()).toEqual([
      [2, "charge"],
      [3, "total"],
      [4, "total"],
    ]);
  });

  it("an unlabelled no-number line equal to the sum blocks saving until the owner decides; «total» posts 500,00, «charge» posts it as unallocated", async () => {
    await createShipOrder(env.handle.db, { placedAt: "2026-10-05T07:00:00Z", handedOverAt: "2026-10-05T12:00:00Z", waybills: [{ number: "20450000009403", weightGrams: 1000, estimate: "500.00" }] });
    const csv = `${HEADER}\n20450000009403;Доставка;500,00;UAH;06.10.2026;\n;;500,00;UAH;;\n`;
    const undecided = input(csv, "S5-T2");
    const check = await checkImport(ctx(), undecided);
    if (!check.ok) throw new Error("refused");
    expect(check.summary.suspectedTotals).toBe(1);
    expect(check.suspectedTotals).toMatchObject([{ ref: "CSV:3", rowNumber: 3, reason: "equals_sum", amount: "500.00", currency: "UAH", decision: null }]);
    const refused = await saveImport(ctx(), { ...undecided, operationId: randomUUID(), expectedSha256: check.sha256 });
    expect(refused).toMatchObject({ status: "refused", refusal: { code: "suspected_total_unconfirmed", params: { count: 1 } } });
    expect(await env.handle.db.select().from(carrierInvoices).where(eq(carrierInvoices.invoiceNumber, "S5-T2"))).toEqual([]);

    const asTotal = await save(input(csv, "S5-T2", { totalDecisions: { "CSV:3": "total" } }));
    expect(asTotal.check.summary).toMatchObject({ suspectedTotals: 0, totalRows: 1, totalsByCurrency: { UAH: "500.00" } });
    if (asTotal.res.status !== "saved") throw new Error(JSON.stringify(asTotal.res));
    expect(await postedOf(asTotal.res.invoiceId)).toEqual([["shipping_cost", "-500.00", "UAH"]]);

    // Інший документ (номер), де власник вирішив «це витрата» — нерозподілена вартість, не губиться.
    const csv2 = `${HEADER}\n20450000009499;Доставка;70,00;UAH;06.10.2026;\n;;70,00;UAH;;\n`;
    const asCharge = await save(input(csv2, "S5-T3", { totalDecisions: { "CSV:3": "charge" } }));
    if (asCharge.res.status !== "saved") throw new Error(JSON.stringify(asCharge.res));
    expect(await postedOf(asCharge.res.invoiceId)).toEqual([
      ["shipping_unallocated", "-70.00", "UAH"],
      ["shipping_unallocated", "-70.00", "UAH"],
    ]);
  });

  it("decisions from the form are validated: unknown values are dropped (still blocked)", async () => {
    const csv = `${HEADER}\n20450000009498;Доставка;80,00;UAH;06.10.2026;\n;;80,00;UAH;;\n`;
    const check = await checkImport(ctx(), input(csv, "S5-T4", { totalDecisions: { "CSV:3": "maybe", "x": "total" } }));
    if (!check.ok) throw new Error("refused");
    expect(check.summary.suspectedTotals).toBe(1);
  });
});

describe("R4-09: a credit note with positive amounts is a credit", () => {
  function doc(n: string, kind: RefCarrierDocument["kind"], wb: string, service: string, amount: string, date: string): RefCarrierDocument {
    return { id: `${n}-${kind}`, carrier: "nova_post", accountRef: "", invoiceNumber: n, kind, sha256: "", invoiceDate: date, total: null, importedAt: AT, rows: [{ rowNumber: 2, number: wb, service, amount, currency: "UAH", chargeDate: date }] };
  }

  it("invoice 520,00 then credit note «Коригування доставки» 52,00 → order delivery 468,00; the credit dated by the credit note (R2)", async () => {
    const o = await createShipOrder(env.handle.db, { placedAt: "2026-10-05T07:00:00Z", handedOverAt: "2026-10-05T12:00:00Z", waybills: [{ number: "20450000009401", weightGrams: 1000, estimate: "520.00" }] });
    const inv = await importDocument(ctx(), { doc: doc("S5-C1", "invoice", "20450000009401", "Доставка", "520.00", "2026-10-06") });
    expect(inv.save.status).toBe("saved");
    const cn = await importDocument(ctx(), { doc: doc("S5-C1", "credit_note", "20450000009401", "Коригування доставки", "52.00", "2026-11-05") });
    expect(cn.check.summary.signFlipped).toBe(1);
    expect(cn.save.status).toBe("saved");
    if (cn.save.status !== "saved") return;
    const [line] = await env.handle.db.select().from(carrierInvoiceLines).where(eq(carrierInvoiceLines.invoiceId, cn.save.invoiceId));
    expect([line!.lineKind, line!.chargeType, line!.amount]).toEqual(["credit", "credit", "-52.00"]);
    const entries = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, o.orderId), like(financeEntries.idempotencyKey, "inv:%"))!);
    expect(entries.map((e) => [e.category, e.amount, e.recognizedOn]).sort()).toEqual([
      ["shipping_cost", "-520.00", "2026-10-05"],
      ["shipping_cost", "52.00", "2026-11-05"],
    ]);
    expect(entries.reduce((a, e) => a + Math.round(Number(e.amount) * 100), 0)).toBe(-46800);
  });

  it("a credit note mixing positive and negative amounts is refused with row errors (nothing posted)", async () => {
    const csv = `${HEADER}\n20450000009401;Коригування;-10,00;UAH;05.11.2026;\n20450000009401;Доставка;30,00;UAH;05.11.2026;\n`;
    const i = input(csv, "S5-C2", { documentKind: "credit_note" });
    const check = await checkImport(ctx(), i);
    if (!check.ok) throw new Error("refused");
    expect(check.rowErrors).toEqual([{ sheet: "CSV", rowNumber: 3, code: "credit_note_mixed_sign" }]);
    const res = await saveImport(ctx(), { ...i, operationId: randomUUID(), expectedSha256: check.sha256 });
    expect(res).toMatchObject({ status: "refused", refusal: { code: "row_errors" } });
  });
});

describe("R4-11: the invoice total is reconciled per currency", () => {
  it("lines 100,00 UAH vs «Сума за рахунком» 100,00 EUR → a difference (foreign lines), save needs confirmation", async () => {
    const csv = `${HEADER}\n20450000009497;Доставка;100,00;UAH;06.10.2026;\n`;
    const i = input(csv, "S5-F1", { controlTotal: "100,00", controlCurrency: "EUR" });
    const check = await checkImport(ctx(), i);
    if (!check.ok) throw new Error("refused");
    expect(check.summary.controlTotal).toEqual({ amount: "100.00", currency: "EUR", lines: "0.00", mismatch: "100.00", foreign: { UAH: "100.00" } });
    expect(check.controlMismatch).toBe(true);
    const res = await saveImport(ctx(), { ...i, operationId: randomUUID(), expectedSha256: check.sha256 });
    expect(res).toMatchObject({ status: "refused", refusal: { code: "total_mismatch_unconfirmed" } });
  });

  it("an empty control currency means «the lines' currency»: 100,00 vs 100,00 UAH matches", async () => {
    const csv = `${HEADER}\n20450000009496;Доставка;100,00;UAH;06.10.2026;\n`;
    const check = await checkImport(ctx(), input(csv, "S5-F2", { controlTotal: "100,00", controlCurrency: "" }));
    if (!check.ok) throw new Error("refused");
    expect(check.summary.controlTotal).toEqual({ amount: "100.00", currency: "UAH", lines: "100.00", mismatch: null, foreign: null });
    expect(check.controlMismatch).toBe(false);
  });
});

describe("R4-12: «amounts without VAT» needs VAT", () => {
  it("no VAT column → row errors vat_required; save refused (the net amount is never posted as the full cost)", async () => {
    const profile = carrierImportProfileSchema.parse({ ...TEST_PROFILE, amountsIncludeVat: false });
    const csv = `${HEADER}\n20450000009495;Доставка;1000,00;UAH;06.10.2026;\n`;
    const i: CheckImportInput = { ...input(csv, "S5-V1"), mapping: { sheetIndex: 0, headerRow: 1, profile } };
    const check = await checkImport(ctx(), i);
    if (!check.ok) throw new Error("refused");
    expect(check.rowErrors).toEqual([{ sheet: "CSV", rowNumber: 2, code: "vat_required" }]);
    const res = await saveImport(ctx(), { ...i, operationId: randomUUID(), expectedSha256: check.sha256 });
    expect(res).toMatchObject({ status: "refused", refusal: { code: "row_errors" } });
  });
});
