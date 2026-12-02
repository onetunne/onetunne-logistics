/**
 * Етап 6, WP5: чисті правила імпорту (docs/stage6-design.md §7.2–§7.5): сума (роздільники профілю, мінус / дужки,
 * «сирий» float Excel), дата, номер накладної (дефіси, пробіли, NBSP, експонента), рядки за профілем (підсумки, рядки
 * без номера, нулі, помилки), тип витрати, зіставлення й правила розбіжностей. Без БД.
 */
import { describe, expect, it } from "vitest";
import { amountVsForecast, duplicatesInFile, isSimilarDocument, manualCostConflict, matchLine, shippingLoss, tupleKey, weightMismatch, type WaybillCandidate } from "~/modules/finance-import/classify";
import { carrierImportProfileSchema, chargeTypeOf, DEFAULT_CHARGE_TYPE_RULES, findHeaderCandidates, headerCells, suggestColumns } from "~/modules/finance-import/profile";
import { mapRows } from "~/modules/finance-import/rows";
import { excelSerialToIso, parseCellAmount, parseCellDate, parseNumericCellAmount, parseTextAmount, parseWeightGrams, waybillFromCell } from "~/modules/finance-import/values";
import { choosePostingDoc, groupNumberNorm } from "~/modules/finance-import/plan.server";

const C = { decimal: "," as const, thousands: " " as const };

describe("amounts (no float for money)", () => {
  it("text with the profile separators; minus, trailing minus and parentheses are negative", () => {
    expect(parseTextAmount("1 234,56", C)).toEqual({ ok: true, value: "1234.56" });
    expect(parseTextAmount("1 234,5", C)).toEqual({ ok: true, value: "1234.50" });
    expect(parseTextAmount("-20,00", C)).toEqual({ ok: true, value: "-20.00" });
    expect(parseTextAmount("20,00-", C)).toEqual({ ok: true, value: "-20.00" });
    expect(parseTextAmount("(20,00)", C)).toEqual({ ok: true, value: "-20.00" });
    expect(parseTextAmount("540 грн", C)).toEqual({ ok: true, value: "540.00" });
    expect(parseTextAmount("1.234,56", { decimal: ",", thousands: "." })).toEqual({ ok: true, value: "1234.56" });
    expect(parseTextAmount("1,234.56", { decimal: ".", thousands: "," })).toEqual({ ok: true, value: "1234.56" });
  });

  it("«1,234» without the right separators is ambiguous / invalid — never a guess", () => {
    expect(parseTextAmount("1,234", { decimal: ".", thousands: "" })).toEqual({ ok: false, error: "amount_ambiguous" });
    expect(parseTextAmount("1,234", C)).toEqual({ ok: false, error: "amount_invalid" });
    expect(parseTextAmount("12,3,4", C).ok).toBe(false);
    expect(parseTextAmount("abc", C).ok).toBe(false);
    expect(parseTextAmount("", C)).toEqual({ ok: false, error: "amount_empty" });
    expect(parseTextAmount("1.234,5", { decimal: ",", thousands: "" })).toEqual({ ok: false, error: "amount_ambiguous" });
  });

  it("raw Excel floats: accepted only within 1e-9 of the 2-digit value", () => {
    expect(parseNumericCellAmount("1234.5599999999999")).toEqual({ ok: true, value: "1234.56" });
    expect(parseNumericCellAmount("540")).toEqual({ ok: true, value: "540.00" });
    expect(parseNumericCellAmount("-20.5")).toEqual({ ok: true, value: "-20.50" });
    expect(parseNumericCellAmount("12.500")).toEqual({ ok: true, value: "12.50" });
    expect(parseNumericCellAmount("0.123")).toEqual({ ok: false, error: "amount_float" });
    expect(parseNumericCellAmount("1.2E+3")).toEqual({ ok: true, value: "1200.00" });
    expect(parseCellAmount({ n: "700" }, C)).toEqual({ ok: true, value: "700.00" });
    expect(parseCellAmount(true, C).ok).toBe(false);
  });
});

describe("dates and weights", () => {
  it("dd.mm.yyyy, yyyy-mm-dd, Excel serial, XLSX date cell", () => {
    expect(parseCellDate("05.10.2026", "dd.mm.yyyy")).toEqual({ ok: true, value: "2026-10-05" });
    expect(parseCellDate("2026-10-05", "dd.mm.yyyy")).toEqual({ ok: true, value: "2026-10-05" });
    expect(parseCellDate({ n: "46300" }, "excel")).toEqual({ ok: true, value: excelSerialToIso(46300)! });
    expect(parseCellDate({ d: "2026-11-10" }, "dd.mm.yyyy")).toEqual({ ok: true, value: "2026-11-10" });
    expect(parseCellDate("31.02.2026", "dd.mm.yyyy")).toEqual({ ok: false, error: "date_invalid" });
    expect(parseCellDate("", "dd.mm.yyyy")).toEqual({ ok: true, value: "" });
    expect(excelSerialToIso(45000)).toBe("2023-03-15");
  });

  it("weight in kg or g", () => {
    expect(parseWeightGrams("2,5", "kg", ",")).toBe(2500);
    expect(parseWeightGrams({ n: "1.2" }, "kg", ",")).toBe(1200);
    expect(parseWeightGrams("1800", "g", ",")).toBe(1800);
    expect(parseWeightGrams("x", "kg", ",")).toBeNull();
  });
});

describe("waybill numbers (§7.4)", () => {
  it("text: NFKC, spaces/NBSP removed, upper case, hyphens kept; exponent / fraction → invalid_number", () => {
    expect(waybillFromCell(" 2045 0000 0000 14 ")).toMatchObject({ ok: true, norm: "20450000000014", numberClass: "ua14" });
    expect(waybillFromCell("abcd1234567890")).toMatchObject({ ok: true, norm: "ABCD1234567890", numberClass: "eu" });
    expect(waybillFromCell("ab-12")).toMatchObject({ ok: true, norm: "AB-12", numberClass: "unrecognized" });
    expect(waybillFromCell("TEST0123456789")).toMatchObject({ ok: true, numberClass: "test" });
    expect(waybillFromCell("2.0451E+13")).toMatchObject({ ok: false, error: "invalid_number" });
    expect(waybillFromCell("2045000000001,5")).toMatchObject({ ok: false, error: "invalid_number" });
  });

  it("numeric XLSX cell: an integer keeps exact digits; exponent or fraction → invalid_number; empty → empty", () => {
    expect(waybillFromCell({ n: "20450000000011" })).toMatchObject({ ok: true, norm: "20450000000011" });
    expect(waybillFromCell({ n: "2.0451E+13" })).toMatchObject({ ok: false, error: "invalid_number" });
    expect(waybillFromCell({ n: "20450000000011.5" })).toMatchObject({ ok: false, error: "invalid_number" });
    expect(waybillFromCell(null)).toMatchObject({ ok: false, error: "empty" });
  });
});

describe("profile and rows", () => {
  const profile = carrierImportProfileSchema.parse({ columns: { waybill: 0, service: 1, amount: 2, currency: 3, serviceDate: 4, weight: 5 }, decimalSeparator: ",", dateFormat: "dd.mm.yyyy" });

  it("decimal separator is mandatory; waybill and amount are required; currency or a constant", () => {
    expect(carrierImportProfileSchema.safeParse({ columns: { waybill: 0, amount: 1 }, constCurrency: "UAH" }).success).toBe(false);
    expect(carrierImportProfileSchema.safeParse({ columns: { waybill: 0 }, decimalSeparator: ",", constCurrency: "UAH" }).success).toBe(false);
    expect(carrierImportProfileSchema.safeParse({ columns: { waybill: 0, amount: 1 }, decimalSeparator: "," }).success).toBe(false);
    expect(carrierImportProfileSchema.safeParse({ columns: { waybill: 0, amount: 0 }, decimalSeparator: ",", constCurrency: "UAH" }).success).toBe(false);
    expect(carrierImportProfileSchema.safeParse({ columns: { waybill: 0, amount: 1 }, decimalSeparator: ",", constCurrency: "UAH" }).success).toBe(true);
  });

  it("totals are only for reconciliation; zero rows skipped; a no-number line with an amount is kept; bad amounts are row errors", () => {
    const sheet = {
      name: "S",
      rows: [
        ["Номер ЕН", "Послуга", "Сума", "Валюта", "Дата послуги", "Вага, кг"],
        ["20450000000011", "Доставка", "540,00", "UAH", "", "1,2"],
        [null, "Зберігання", "40,00", "UAH"],
        ["20450000000012", "Доставка", "0,00", "UAH"],
        ["20450000000013", "Доставка", "1,234,5", "UAH"],
        ["20450000000014", "Митні платежі", "120,00", "UAH", "05.11.2026"],
        ["20450000000015", "Коригування", "-20,00", "грн"],
        [null, "Разом", "720,00", "UAH"],
        [],
      ],
    };
    const m = mapRows(sheet, 1, profile);
    expect(m.zeroRows).toBe(1);
    expect(m.errors).toEqual([{ sheet: "S", rowNumber: 5, code: "amount_invalid" }]);
    expect(m.lines.map((l) => [l.rowNumber, l.lineKind, l.chargeType, l.amount, l.currency, l.waybillNorm])).toEqual([
      [2, "charge", "delivery", "540.00", "UAH", "20450000000011"],
      [3, "charge", "storage", "40.00", "UAH", null],
      [6, "charge", "customs_duty", "120.00", "UAH", "20450000000014"],
      [7, "credit", "credit", "-20.00", "UAH", "20450000000015"],
      [8, "total", "delivery", "720.00", "UAH", null],
    ]);
    expect(m.lines[0]!.billedWeightGrams).toBe(1200);
    expect(m.lines[2]!.chargeDate).toBe("2026-11-05");
  });

  it("VAT: amounts with VAT → excl = amount − VAT; amounts without VAT → amount = excl + VAT", () => {
    const withVat = carrierImportProfileSchema.parse({ columns: { waybill: 0, amount: 1, vat: 2 }, decimalSeparator: ",", constCurrency: "UAH" });
    const sheet = { name: "S", rows: [["ЕН", "Сума", "ПДВ"], ["20450000000011", "120,00", "20,00"]] };
    expect(mapRows(sheet, 1, withVat).lines[0]).toMatchObject({ amount: "120.00", amountExclVat: "100.00", vatAmount: "20.00" });
    const noVat = carrierImportProfileSchema.parse({ columns: { waybill: 0, amount: 1, vat: 2 }, decimalSeparator: ",", constCurrency: "UAH", amountsIncludeVat: false });
    expect(mapRows(sheet, 1, noVat).lines[0]).toMatchObject({ amount: "140.00", amountExclVat: "120.00", vatAmount: "20.00" });
  });

  it("header detection (dictionary + waybill numbers below) and column suggestion", () => {
    const sheet = { name: "S", rows: [["ТОВ «Вигаданий перевізник»"], ["Рахунок № 1234"], ["Номер ЕН", "Послуга", "Сума, грн", "Валюта", "Дата послуги", "Вага"], ["20450000000011", "Доставка", "540,00", "UAH", "", ""]] };
    const [best] = findHeaderCandidates([sheet]);
    expect(best).toMatchObject({ sheetIndex: 0, headerRow: 3 });
    expect(suggestColumns(headerCells(sheet, 3))).toMatchObject({ waybill: 0, service: 1, amount: 2, currency: 3, serviceDate: 4, weight: 5 });
  });

  it("charge type rules (§7.2): rule by service name, explicit type column, negative without a rule → credit", () => {
    expect(chargeTypeOf("Зберігання на складі", "", false, DEFAULT_CHARGE_TYPE_RULES)).toBe("storage");
    expect(chargeTypeOf("Доставка", "return_delivery", false, DEFAULT_CHARGE_TYPE_RULES)).toBe("return_delivery");
    expect(chargeTypeOf("Коригування", "", true, DEFAULT_CHARGE_TYPE_RULES)).toBe("credit");
    expect(chargeTypeOf("Доставка", "", false, [{ match: "exact", text: "доставка", chargeType: "other" }])).toBe("other");
  });
});

describe("matching and discrepancy rules (§7.4, §7.5)", () => {
  const cand = (over: Partial<WaybillCandidate>): WaybillCandidate => ({ kind: "shipment", id: "s1", orderId: "o1", carrierCode: "nova_post", numberNorm: "20450000000011", cancelled: false, handedOver: true, orderState: "recognized", weightGrams: 1200, ...over });
  const line = (norm: string | null, invalid = false) => ({ waybillNorm: norm, invalidNumber: invalid });

  it("matched / unmatched / ambiguous / carrier_mismatch / cancelled / not handed over / order not recognized / invalid / no number", () => {
    expect(matchLine(line("20450000000011"), "nova_post", [cand({})]).code).toBe("matched");
    expect(matchLine(line("20450000000099"), "nova_post", [cand({})]).code).toBe("unmatched_waybill");
    expect(matchLine(line("20450000000011"), "nova_post", [cand({}), cand({ id: "s2", orderId: "o2" })]).code).toBe("ambiguous_match");
    expect(matchLine(line("20450000000011"), "nova_post", [cand({ carrierCode: "dhl" })]).code).toBe("carrier_mismatch");
    expect(matchLine(line("20450000000011"), "nova_post", [cand({ cancelled: true })])).toMatchObject({ code: "shipment_cancelled", orderId: null, foundOrderId: "o1" });
    expect(matchLine(line("20450000000011"), "nova_post", [cand({ handedOver: false })]).code).toBe("shipment_not_handed_over");
    expect(matchLine(line("20450000000011"), "nova_post", [cand({ orderState: "closed_unrecognized" })]).code).toBe("order_not_recognized");
    expect(matchLine(line(null, true), "nova_post", []).code).toBe("invalid_number");
    expect(matchLine(line(null), "nova_post", []).code).toBe("no_number");
    // Зовнішній номер без перевізника (Shopify) — збіг для будь-якого; активне відправлення важливіше за скасоване.
    expect(matchLine(line("20450000000011"), "nova_post", [cand({ kind: "external", carrierCode: null })]).code).toBe("matched");
    expect(matchLine(line("20450000000011"), "nova_post", [cand({ id: "s0", cancelled: true }), cand({ id: "s9" })]).candidate?.id).toBe("s9");
  });

  it("thresholds: amount vs forecast, weight, shipping loss, manual cost, duplicates, similarity", () => {
    const t = { percent: 15, minMinor: 5000n, weightPercent: 10, weightMinGrams: 100, lossMinMinor: 5000n };
    expect(amountVsForecast(54000n, 52000n, t)).toBe(false);
    expect(amountVsForecast(70000n, 50000n, t)).toBe(true);
    expect(weightMismatch(2500, 2000, t)).toBe(true);
    expect(weightMismatch(2100, 2000, t)).toBe(false);
    expect(shippingLoss(70000n, 48500n, t)).toEqual({ lossMinor: 21500n, flagged: true });
    expect(manualCostConflict({ shipping: false, duties: true }, "customs_duty")).toBe("duties_paid");
    expect(manualCostConflict({ shipping: true, duties: false }, "storage")).toBeNull();
    const l = (n: string, a = "540.00") => ({ waybillNorm: n, waybillRaw: n, serviceName: "Доставка", amount: a, currency: "UAH" });
    expect(duplicatesInFile([l("1"), l("2"), l("1")])).toEqual([2]);
    expect(isSimilarDocument([l("1"), l("2")].map(tupleKey), new Set([tupleKey(l("1"))]))).toBe(true);
    expect(isSimilarDocument([l("1"), l("2"), l("3")].map(tupleKey), new Set([tupleKey(l("1"))]))).toBe(false);
  });

  it("one posting document per number: specification lines > invoice lines > invoice total; credit notes in their own group", () => {
    const d = (kind: "invoice" | "specification" | "credit_note", rows: number, total: string | null) => ({ documentKind: kind, rowCount: rows, controlTotal: total });
    expect(choosePostingDoc([d("invoice", 0, "2000.00"), d("specification", 3, null)])?.documentKind).toBe("specification");
    expect(choosePostingDoc([d("invoice", 5, "2000.00")])?.rowCount).toBe(5);
    expect(choosePostingDoc([d("invoice", 0, "2000.00")])?.controlTotal).toBe("2000.00");
    expect(choosePostingDoc([d("invoice", 0, "0.00")])).toBeNull();
    expect(groupNumberNorm("invoice", " 12 34 ")).toBe("1234");
    expect(groupNumberNorm("credit_note", "7001")).toBe("CN:7001");
  });
});
