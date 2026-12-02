/**
 * Етап 6, крок S5 (пакет P2): регресії незалежного фінального огляду для рядків імпорту рахунків — чисті правила
 * (`mapRows`, `totalLabelMatch`), без БД. Дані вигадані.
 * - R4-08: рядок підсумку з підписом не дослівно («Разом:», «Всього до сплати», «Разом з ПДВ») НЕ стає витратою без
 *   номера; рядок без номера, сума якого дорівнює Σ рядків, чи рядок після підсумку — ПІДОЗРА (рішення власника);
 * - R4-09: кредит-нота з додатними сумами — кредити (знак «−»); змішані знаки — помилка рядка;
 * - R4-12: «суми без ПДВ» без колонки / значення ПДВ — помилка рядка `vat_required`.
 */
import { describe, expect, it } from "vitest";
import { carrierImportProfileSchema, totalLabelMatch, DEFAULT_TOTAL_LABELS } from "~/modules/finance-import/profile";
import { mapRows } from "~/modules/finance-import/rows";

const profile = carrierImportProfileSchema.parse({
  columns: { waybill: 0, service: 1, amount: 2, currency: 3, serviceDate: 4 },
  decimalSeparator: ",",
});
const H = ["Номер ЕН", "Послуга", "Сума", "Валюта", "Дата послуги"];
const sheet = (...rows: Array<Array<string | null>>) => ({ name: "S", rows: [H, ...rows] });
const kinds = (m: ReturnType<typeof mapRows>) => m.lines.map((l) => [l.rowNumber, l.lineKind, l.amount, l.suspectedTotal]);
/** Σ рядків, що проводяться (не підсумки). */
const posted = (m: ReturnType<typeof mapRows>) => m.lines.filter((l) => l.lineKind !== "total").reduce((a, l) => a + Math.round(Number(l.amount) * 100), 0) / 100;

describe("R4-08: total-row labels are matched robustly", () => {
  it("exact after stripping edge punctuation; prefix only at a word boundary", () => {
    expect(totalLabelMatch("Разом:", DEFAULT_TOTAL_LABELS)).toBe("exact");
    expect(totalLabelMatch(" ВСЬОГО. ", DEFAULT_TOTAL_LABELS)).toBe("exact");
    expect(totalLabelMatch("Всього до сплати", DEFAULT_TOTAL_LABELS)).toBe("prefix");
    expect(totalLabelMatch("До сплати:", DEFAULT_TOTAL_LABELS)).toBe("exact");
    expect(totalLabelMatch("Разом з ПДВ", DEFAULT_TOTAL_LABELS)).toBe("prefix");
    expect(totalLabelMatch("Разом по накладних", DEFAULT_TOTAL_LABELS)).toBe("prefix");
    expect(totalLabelMatch("Total amount", DEFAULT_TOTAL_LABELS)).toBe("prefix");
    expect(totalLabelMatch("Разомпослуга", DEFAULT_TOTAL_LABELS)).toBeNull();
    expect(totalLabelMatch("Totality", DEFAULT_TOTAL_LABELS)).toBeNull();
    expect(totalLabelMatch("Доставка", DEFAULT_TOTAL_LABELS)).toBeNull();
  });

  it("reviewer scenario: «Разом:» and «Всього до сплати» after a 500,00 line are totals, not costs (500,00 posted, not 1 500,00)", () => {
    const m = mapRows(sheet(["20450000000402", "Доставка", "500,00", "UAH", "06.10.2026"], [null, "Разом:", "500,00", "UAH", null], [null, "Всього до сплати", "500,00", "UAH", null]), 1, profile);
    expect(kinds(m)).toEqual([
      [2, "charge", "500.00", null],
      [3, "total", "500.00", null],
      [4, "total", "500.00", null],
    ]);
    expect(posted(m)).toBe(500);
    expect(m.errors).toEqual([]);
  });

  it("a prefix label whose amount equals the sum («Разом з ПДВ» = Σ) is a total; when it differs it is a suspected total, not a silent cost", () => {
    const ok = mapRows(sheet(["20450000000402", "Доставка", "400,00", "UAH", null], [null, "Зберігання", "100,00", "UAH", null], [null, "Разом з ПДВ", "500,00", "UAH", null]), 1, profile);
    expect(kinds(ok)).toEqual([
      [2, "charge", "400.00", null],
      [3, "charge", "100.00", null],
      [4, "total", "500.00", null],
    ]);
    const differs = mapRows(sheet(["20450000000402", "Доставка", "400,00", "UAH", null], [null, "Разом з ПДВ", "480,00", "UAH", null]), 1, profile);
    expect(kinds(differs)).toEqual([
      [2, "charge", "400.00", null],
      [3, "charge", "480.00", "label_not_sum"],
    ]);
  });

  it("an unlabelled no-number line equal to the sum, and a no-number line after a total, are suspected totals", () => {
    const m = mapRows(
      sheet(["20450000000402", "Доставка", "300,00", "UAH", null], ["20450000000403", "Доставка", "200,00", "UAH", null], [null, null, "500,00", "UAH", null], [null, "ПДВ", "100,00", "UAH", null]),
      1,
      profile,
    );
    expect(kinds(m)).toEqual([
      [2, "charge", "300.00", null],
      [3, "charge", "200.00", null],
      [4, "charge", "500.00", "equals_sum"],
      [5, "charge", "100.00", "after_total"],
    ]);
  });

  it("the owner's decisions: «total» → line_kind total (not posted), «charge» → an ordinary no-number cost", () => {
    const rows = sheet(["20450000000402", "Доставка", "500,00", "UAH", null], [null, null, "500,00", "UAH", null]);
    const asTotal = mapRows(rows, 1, profile, { totalDecisions: { "S:3": "total" } });
    expect(kinds(asTotal)).toEqual([
      [2, "charge", "500.00", null],
      [3, "total", "500.00", "equals_sum"],
    ]);
    expect(posted(asTotal)).toBe(500);
    const asCharge = mapRows(rows, 1, profile, { totalDecisions: { "S:3": "charge" } });
    expect(kinds(asCharge)).toEqual([
      [2, "charge", "500.00", null],
      [3, "charge", "500.00", "equals_sum"],
    ]);
  });

  it("a storage line before the total, and a numbered line whose service starts like a label, stay ordinary costs", () => {
    const m = mapRows(
      sheet(["20450000000402", "Total care", "500,00", "UAH", null], [null, "Зберігання", "35,00", "UAH", null], [null, "Разом", "535,00", "UAH", null]),
      1,
      profile,
    );
    expect(kinds(m)).toEqual([
      [2, "charge", "500.00", null],
      [3, "charge", "35.00", null],
      [4, "total", "535.00", null],
    ]);
  });
});

describe("R4-09: credit-note sign", () => {
  const rows = sheet(["20450000000401", "Коригування доставки", "52,00", "UAH", "05.11.2026"], ["20450000000402", "Повернення коштів за мито", "10,00", "UAH", null], [null, "Разом", "62,00", "UAH", null]);

  it("a credit note listing positive amounts posts every line as a credit (negative), the rule type kept; the total row untouched", () => {
    const m = mapRows(rows, 1, profile, { documentKind: "credit_note" });
    expect(m.lines.map((l) => [l.rowNumber, l.lineKind, l.chargeType, l.amount])).toEqual([
      [2, "credit", "credit", "-52.00"],
      [3, "credit", "customs_duty", "-10.00"],
      [4, "total", "delivery", "62.00"],
    ]);
    expect(m.signFlipped).toBe(2);
    expect(m.errors).toEqual([]);
  });

  it("the same file as an invoice keeps positive charges; a credit note with negative amounts is unchanged", () => {
    const inv = mapRows(rows, 1, profile, { documentKind: "invoice" });
    expect(inv.lines.slice(0, 2).map((l) => [l.lineKind, l.amount])).toEqual([
      ["charge", "52.00"],
      ["charge", "10.00"],
    ]);
    expect(inv.signFlipped).toBe(0);
    const neg = mapRows(sheet(["20450000000401", "Коригування доставки", "-52,00", "UAH", null]), 1, profile, { documentKind: "credit_note" });
    expect(neg.lines.map((l) => [l.lineKind, l.chargeType, l.amount])).toEqual([["credit", "credit", "-52.00"]]);
    expect(neg.signFlipped).toBe(0);
  });

  it("mixed signs in a credit note are ambiguous → row errors on the positive lines (save blocked), never a charge", () => {
    const m = mapRows(sheet(["20450000000401", "Коригування", "-52,00", "UAH", null], ["20450000000402", "Доставка", "30,00", "UAH", null]), 1, profile, { documentKind: "credit_note" });
    expect(m.errors).toEqual([{ sheet: "S", rowNumber: 3, code: "credit_note_mixed_sign" }]);
    expect(m.lines.map((l) => [l.rowNumber, l.amount])).toEqual([[2, "-52.00"]]);
  });
});

describe("R4-12: amounts without VAT need a VAT value", () => {
  it("no VAT column → every cost line is a row error (the net amount never becomes the full cost)", () => {
    const noVatCol = carrierImportProfileSchema.parse({ columns: { waybill: 0, amount: 1 }, decimalSeparator: ",", constCurrency: "UAH", amountsIncludeVat: false });
    const m = mapRows({ name: "S", rows: [["ЕН", "Сума"], ["20450000000011", "1000,00"], [null, "Разом"]] }, 1, noVatCol);
    expect(m.errors).toEqual([{ sheet: "S", rowNumber: 2, code: "vat_required" }]);
    expect(m.lines).toEqual([]);
  });

  it("an empty VAT cell is a row error; a filled one gives the gross amount", () => {
    const p = carrierImportProfileSchema.parse({ columns: { waybill: 0, amount: 1, vat: 2 }, decimalSeparator: ",", constCurrency: "UAH", amountsIncludeVat: false });
    const m = mapRows({ name: "S", rows: [["ЕН", "Сума", "ПДВ"], ["20450000000011", "1000,00", ""], ["20450000000012", "1000,00", "200,00"], ["20450000000013", "500,00", "0,00"]] }, 1, p);
    expect(m.errors).toEqual([{ sheet: "S", rowNumber: 2, code: "vat_required" }]);
    expect(m.lines.map((l) => [l.rowNumber, l.amount, l.amountExclVat, l.vatAmount])).toEqual([
      [3, "1200.00", "1000.00", "200.00"],
      [4, "500.00", "500.00", "0.00"],
    ]);
  });
});
