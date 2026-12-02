/**
 * Етап 6, WP11: чисті частини фінансових демо-даних — календар (Київ), гроші замовлень (знижка, податок у ціні, валюта
 * покупця, комісія Shopify Payments), номери накладних, документи рахунку перевізника (які накладні й у якому документі),
 * перелік сценаріїв §19 у даних; вмикач засівання у Vitest.
 */
import { afterEach, describe, expect, it } from "vitest";
import { DEMO_FINANCE_SEED_ENV, demoCalendar, demoFinanceSeedEnabled, demoInvoiceDocs, type DemoShipmentPlan } from "~/db/seed/demo-finance.server";
import {
  DEMO_DUTY,
  DEMO_ORDER_FINANCE,
  DEMO_STORAGE,
  DEMO_UNMATCHED,
  demoOrderMoney,
  demoParcelWeightGrams,
  demoWaybillNumber,
  discountedUnitPrice,
  invoiceLineAmount,
  invoiceVariancePermille,
  paypalRuleFee,
  platformThirdPartyFee,
  shopifyPaymentsFee,
} from "~/db/seed/demo-finance-data";
import { DEMO_ORDERS, DEMO_SALES_HISTORY } from "~/db/seed/demo-data";
import { DEMO_INVOICE_HEADER, DEMO_INVOICE_TITLE, demoCarrierInvoiceCsv, demoInvoiceRowsTotal } from "~/db/seed/fixtures/demo-carrier-invoice-1";

describe("demo calendar (Kyiv)", () => {
  it("months M0…M3 from the Kyiv date (late evening UTC is already the next day in Kyiv)", () => {
    expect(demoCalendar(new Date("2026-12-01T10:00:00Z"))).toMatchObject({ today: "2026-12-01", m0: "2026-12-01", m1: "2026-11-01", m2: "2026-10-01", m3: "2026-09-01" });
    expect(demoCalendar(new Date("2026-11-30T22:30:00Z"))).toMatchObject({ today: "2026-12-01", m1: "2026-11-01" });
    expect(demoCalendar(new Date("2027-01-15T10:00:00Z"))).toMatchObject({ m1: "2026-12-01", m2: "2026-11-01", m3: "2026-10-01" });
  });
});

describe("demo order money", () => {
  it("discount per unit (half away from zero), totals, discount memo", () => {
    expect(discountedUnitPrice("14.90", 15)).toBe("12.67");
    expect(discountedUnitPrice("34.50", 10)).toBe("31.05");
    expect(discountedUnitPrice("29.00", undefined)).toBe("29.00");
    const m = demoOrderMoney(
      [
        { variant: "grips-black", quantity: 3 },
        { variant: "bag-black", quantity: 2 },
      ],
      "12.00",
      { gateway: "paypal", discount: { code: "MAX15", percent: 15 } },
    );
    expect(m.lines.map((l) => [l.discountedUnitPrice, l.total, l.discount, l.tax])).toEqual([
      ["12.67", "38.01", "6.69", "0.00"],
      ["33.15", "66.30", "11.70", "0.00"],
    ]);
    expect([m.subtotal, m.total, m.tax]).toEqual(["104.31", "116.31", "0.00"]);
  });

  it("prices with tax (19 %): the tax inside the line total; presentment GBP at the fictional rate", () => {
    const m = demoOrderMoney([{ variant: "bag-black", quantity: 1 }], "12.00", { gateway: "shopify_payments", taxIncludedPercent: 19, presentmentGbp: true });
    // 39,00 × 19 / 119 = 6,226… → 6,23
    expect([m.lines[0]!.total, m.lines[0]!.tax]).toEqual(["39.00", "6.23"]);
    expect(m.presentment("100.00")).toBe("86.00");
    expect(m.presentment("0.01")).toBe("0.01");
    expect(demoOrderMoney([{ variant: "bag-black", quantity: 1 }], "0.00", { gateway: "paypal" }).presentment("1.00")).toBeNull();
  });

  it("fees: Shopify Payments 2,9 % + 0,30 EUR (fact), PayPal 3,4 % + 0,35 EUR (rule), third-party platform 2,00 %", () => {
    expect(shopifyPaymentsFee("100.00")).toBe("3.20");
    expect(shopifyPaymentsFee("39.00")).toBe("1.43");
    expect(paypalRuleFee("100.00")).toBe("3.75");
    expect(platformThirdPartyFee("123.45")).toBe("2.47");
  });

  it("waybill numbers and parcel weights", () => {
    expect(demoWaybillNumber("#0978")).toBe("TEST0000000978");
    expect(demoWaybillNumber("#0982", 2)).toBe("TEST0000010982");
    expect(demoParcelWeightGrams([{ variant: "tire-std", quantity: 1 }])).toBe(1100);
    expect(demoParcelWeightGrams([{ variant: "grips-black", quantity: 2 }])).toBe(400);
  });

  it("invoice amounts: carrier estimate ± 10 % (deterministic), +40 % for the over-threshold line", () => {
    for (const n of DEMO_SALES_HISTORY.map((h) => h.number)) {
      const p = invoiceVariancePermille(n);
      expect(p >= -100n && p <= 100n).toBe(true);
    }
    expect(invoiceLineAmount("300.00", "#0983", { gateway: "paypal", invoiceOverForecast: true })).toBe("420.00");
  });
});

describe("demo data covers every §19 scenario (orders unchanged)", () => {
  it("finance properties by order number", () => {
    const f = Object.entries(DEMO_ORDER_FINANCE);
    const count = (p: (x: (typeof f)[number][1]) => boolean) => f.filter(([, x]) => p(x)).length;
    expect(count((x) => Boolean(x.discount))).toBe(4);
    expect(count((x) => x.discount?.code === "PART10")).toBe(2);
    expect(count((x) => x.referral === "maxride")).toBe(2);
    expect(count((x) => Boolean(x.presentmentGbp))).toBe(2);
    expect(count((x) => Boolean(x.test))).toBe(1);
    expect(count((x) => Boolean(x.shippedOutside))).toBe(1);
    expect(count((x) => x.taxIncludedPercent === 19)).toBe(1);
    expect(count((x) => Boolean(x.lostDispute))).toBe(1);
    expect(count((x) => Boolean(x.partialReturn))).toBe(1);
    expect(count((x) => Boolean(x.fullRefundBeforeShipment))).toBe(1);
    expect(count((x) => Boolean(x.fullRefundAfterPayout))).toBe(1);
    expect(count((x) => Boolean(x.carrierReturnCode))).toBe(1);
    expect(count((x) => Boolean(x.deliveryProblem))).toBe(2);
    expect(count((x) => Boolean(x.ddp))).toBe(1);
    expect(count((x) => Boolean(x.cancelledFirstWaybill))).toBe(1);
    expect(new Set(f.map(([, x]) => x.gateway))).toEqual(new Set(["shopify_payments", "paypal", "bank"]));
    // Кожне демо-замовлення має властивості; кількість замовлень не змінено (тести етапу 5).
    expect(Object.keys(DEMO_ORDER_FINANCE).sort()).toEqual([...DEMO_SALES_HISTORY, ...DEMO_ORDERS].map((o) => o.number).sort());
    expect(DEMO_SALES_HISTORY).toHaveLength(18);
  });
});

describe("demo carrier invoice documents", () => {
  const plan = (number: string, handedOver: string, extra: Partial<DemoShipmentPlan> = {}): DemoShipmentPlan => ({
    orderId: number,
    number,
    shipmentId: `s-${number}`,
    waybill: demoWaybillNumber(number),
    weightGrams: 1000,
    handedOverAt: new Date(`${handedOver}T09:00:00Z`),
    deliveredAt: null,
    country: "DE",
    ddp: false,
    estimate: "270.00",
    ...extra,
  });

  it("invoiced: handed over 30+ days ago OR before last month (a short February does not leave January uninvoiced)", () => {
    const cal = demoCalendar(new Date("2027-03-01T10:00:00Z"));
    const docs = demoInvoiceDocs([plan("#0981", "2026-12-15"), plan("#0982", "2027-01-31"), plan("#0983", "2027-02-10"), plan("#0985", "2027-01-20", { ddp: true })], cal);
    expect(docs.earlier.number).toBe("DEMO-НП-2026-12");
    expect(docs.main.number).toBe("DEMO-НП-2027-01");
    // Давніший рахунок: накладна до позаминулого місяця + перша накладна основного (нарахована потім удруге).
    expect(docs.earlier.rows.map((r) => r.waybill)).toEqual([demoWaybillNumber("#0981"), demoWaybillNumber("#0985")]);
    const main = docs.main.rows;
    expect(main.filter((r) => r.service === "Доставка" && r.waybill !== DEMO_UNMATCHED.waybill).map((r) => r.waybill)).toEqual([demoWaybillNumber("#0985"), demoWaybillNumber("#0982")]);
    expect(main.find((r) => r.service === DEMO_DUTY.service)).toMatchObject({ waybill: demoWaybillNumber("#0985"), amount: DEMO_DUTY.amount });
    expect(main.find((r) => r.waybill === DEMO_UNMATCHED.waybill)).toMatchObject({ amount: DEMO_UNMATCHED.amount });
    expect(main.find((r) => r.waybill === "")).toMatchObject({ service: DEMO_STORAGE.service, amount: DEMO_STORAGE.amount });
    expect(main.some((r) => r.waybill === demoWaybillNumber("#0983"))).toBe(false);
    expect(docs.main.total).toBe(demoInvoiceRowsTotal(main));
    expect(docs.main.date).toBe("2027-01-31");
  });

  it("CSV text: fictional title, empty line, header, «;» and decimal comma, kg with 3 decimals, «Разом»", () => {
    const csv = demoCarrierInvoiceCsv([{ waybill: "TEST0000000978", serviceDate: "2026-10-05", service: "Доставка", weightGrams: 1400, amount: "318.00", currency: "UAH" }]);
    expect(csv.split("\r\n")).toEqual([DEMO_INVOICE_TITLE, "", DEMO_INVOICE_HEADER, "TEST0000000978;05.10.2026;Доставка;1,400;318,00;UAH", ";;Разом;;318,00;UAH", ""]);
    expect(demoCarrierInvoiceCsv([], { total: "1234.50", currency: "UAH" }).split("\r\n")[3]).toBe(";;Разом;;1234,50;UAH");
  });
});

describe("seed switch in Vitest", () => {
  afterEach(() => {
    delete process.env[DEMO_FINANCE_SEED_ENV];
  });
  it("off by default under Vitest (other packages seed their own rates and facts), on with the explicit variable", () => {
    delete process.env[DEMO_FINANCE_SEED_ENV];
    expect(demoFinanceSeedEnabled()).toBe(false);
    process.env[DEMO_FINANCE_SEED_ENV] = "1";
    expect(demoFinanceSeedEnabled()).toBe(true);
  });
});
