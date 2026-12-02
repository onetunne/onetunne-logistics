/**
 * Етап 6, WP11: демо-рахунок перевізника імпортовано СПРАВЖНІМ сервісом WP5 (checkImport → saveImport) з рядкового
 * модуля фікстури — кожен шлях імпорту §19 п. 9: рахунок лише з підсумком → специфікація з рядками (проводить
 * специфікація, підсумок сторновано), рядок понад поріг (amount_vs_forecast), платна вага понад розрахункову
 * (weight_mismatch), мито DDP (customs_duty → duties_paid), незіставлений TEST9999999999, зберігання без номера
 * (shipping_unallocated), дубль рядка іншого рахунку (possible_double_billing); новіші відправлення — без факту;
 * повторний імпорт того самого файла — «Цей файл уже імпортовано».
 */
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "~/db/schema";
import { demoCalendar, DEMO_FINANCE_OWNER, type DemoCalendar } from "~/db/seed/demo-finance.server";
import { DEMO_DUTY, DEMO_STORAGE, DEMO_UNMATCHED, demoWaybillNumber } from "~/db/seed/demo-finance-data";
import {
  DEMO_INVOICE_ACCOUNT,
  DEMO_INVOICE_HEADER_ROW,
  DEMO_INVOICE_NUMBER_PREFIX,
  DEMO_INVOICE_PROFILE,
  demoCarrierInvoiceCsv,
  type DemoInvoiceRow,
} from "~/db/seed/fixtures/demo-carrier-invoice-1";
import { fromMinor, toMinor } from "~/lib/money";
import { addDays, businessDate } from "~/lib/periods";
import { checkImport } from "~/modules/finance-import/import.server";
import { financeKeys } from "~/modules/finance/core/keys";
import { createFinanceDemoEnv } from "./helpers";
import type { TestEnv } from "../../helpers";

let env: TestEnv;
let cal: DemoCalendar;
beforeAll(async () => {
  cal = demoCalendar(new Date());
  env = await createFinanceDemoEnv();
}, 180_000);
afterAll(async () => {
  await env?.close();
});
const db = () => env.handle.db;

async function docs() {
  const rows = await db().select().from(schema.carrierInvoices).orderBy(asc(schema.carrierInvoices.importedAt));
  const earlier = rows.find((r) => r.invoiceNumber === `${DEMO_INVOICE_NUMBER_PREFIX}${cal.m3.slice(0, 7)}`)!;
  const total = rows.find((r) => r.invoiceNumber === `${DEMO_INVOICE_NUMBER_PREFIX}${cal.m2.slice(0, 7)}` && r.documentKind === "invoice")!;
  const spec = rows.find((r) => r.documentKind === "specification")!;
  return { rows, earlier, total, spec };
}
async function linesOf(invoiceId: string) {
  return db().select().from(schema.carrierInvoiceLines).where(eq(schema.carrierInvoiceLines.invoiceId, invoiceId)).orderBy(asc(schema.carrierInvoiceLines.rowNumber));
}
async function discrepancies(type: string) {
  return db().select().from(schema.financeDiscrepancies).where(eq(schema.financeDiscrepancies.type, type));
}

describe("demo carrier invoice: imported through the real WP5 service", () => {
  it("three documents of the test carrier: an earlier invoice with lines, an invoice with only a total and its specification", async () => {
    const { rows, earlier, total, spec } = await docs();
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.carrierCode === "test" && r.accountRef === DEMO_INVOICE_ACCOUNT && r.status === "active" && r.importedBy === DEMO_FINANCE_OWNER.id)).toBe(true);
    expect([earlier.documentKind, earlier.posting]).toEqual(["invoice", true]);
    expect([total.documentKind, total.posting, total.rowCount]).toEqual(["invoice", false, 0]);
    expect([spec.posting, spec.parentInvoiceId, spec.invoiceNumber]).toEqual([true, total.id, total.invoiceNumber]);
    // Підсумок рахунку = Σ рядків специфікації (без invoice_total_mismatch).
    const specLines = (await linesOf(spec.id)).filter((l) => l.lineKind !== "total");
    expect(total.controlTotal).toBe(fromMinor(specLines.reduce((s, l) => s + toMinor(l.amount), 0n)));
    expect(await discrepancies("invoice_total_mismatch")).toEqual([]);
  });

  it("the specification posts its lines; the earlier total-only posting is reversed", async () => {
    const { total } = await docs();
    const key = financeKeys.invoiceTotal(total.id);
    const rows = await db().select().from(schema.financeEntries).where(eq(schema.financeEntries.sourceId, total.id));
    const original = rows.find((r) => r.idempotencyKey === key);
    expect(original?.category).toBe("shipping_unallocated");
    expect(rows.some((r) => r.reversesEntryId === original!.id)).toBe(true);
  });

  it("matched lines: every shipment older than 30 days (or before last month) has a charge line; newer ones stay forecast", async () => {
    const lines = await db().select().from(schema.carrierInvoiceLines).where(inArray(schema.carrierInvoiceLines.matchStatus, ["matched"]));
    const shipped = await db().select().from(schema.shipments).where(and(eq(schema.shipments.createdBy, "demo"), eq(schema.shipments.status, "created")));
    for (const s of shipped) {
      const on = businessDate(s.handedOverAt!);
      const invoiced = on <= addDays(cal.today, -30) || on < cal.m1;
      const own = lines.filter((l) => l.shipmentId === s.id && l.chargeType === "delivery");
      expect([s.waybillNumber, own.length > 0]).toEqual([s.waybillNumber, invoiced]);
    }
  });

  it("amount_vs_forecast (a line 40 % over the carrier estimate) and weight_mismatch (billed weight + 800 g)", async () => {
    const over = await discrepancies("amount_vs_forecast");
    const ids = new Map((await db().select({ id: schema.orders.id, n: schema.orders.orderNumber }).from(schema.orders)).map((o) => [o.id, o.n]));
    expect(over.map((d) => ids.get(d.orderId!))).toContain("#0983");
    for (const d of over) expect(toMinor((d.details as { amount: string }).amount)).toBeGreaterThan(0n);
    const weight = await discrepancies("weight_mismatch");
    expect(weight.map((d) => ids.get(d.orderId!))).toEqual(["#0986"]);
  });

  it("customs duty of the DDP shipment → duties_paid of the order (invoice basis)", async () => {
    const [order] = await db().select({ id: schema.orders.id }).from(schema.orders).where(eq(schema.orders.orderNumber, "#0985"));
    const duty = await db().select().from(schema.carrierInvoiceLines).where(eq(schema.carrierInvoiceLines.chargeType, "customs_duty"));
    expect(duty.map((l) => [l.orderId, l.amount, l.serviceName])).toEqual([[order!.id, DEMO_DUTY.amount, DEMO_DUTY.service]]);
    const posted = await db().select().from(schema.financeEntries).where(and(eq(schema.financeEntries.orderId, order!.id), eq(schema.financeEntries.category, "duties_paid")));
    expect(posted.map((e) => e.amount)).toEqual([fromMinor(-toMinor(DEMO_DUTY.amount))]);
  });

  it("unmatched TEST9999999999 and storage without a number → shipping_unallocated period costs", async () => {
    const { spec } = await docs();
    const lines = await linesOf(spec.id);
    const unmatched = lines.find((l) => l.waybillNorm === DEMO_UNMATCHED.waybill)!;
    expect([unmatched.matchStatus, unmatched.orderId]).toEqual(["unmatched", null]);
    expect((await discrepancies("unmatched_waybill")).map((d) => (d.details as { invoiceId: string }).invoiceId)).toEqual([spec.id]);
    const storage = lines.find((l) => l.waybillRaw === null && l.lineKind === "charge")!;
    expect([storage.chargeType, storage.amount, storage.serviceName]).toEqual(["storage", DEMO_STORAGE.amount, DEMO_STORAGE.service]);
    const unallocated = await db()
      .select()
      .from(schema.financeEntries)
      .where(and(eq(schema.financeEntries.category, "shipping_unallocated"), isNull(schema.financeEntries.orderId), inArray(schema.financeEntries.sourceId, [unmatched.id, storage.id])));
    expect(unallocated.map((e) => e.amount).sort()).toEqual([fromMinor(-toMinor(DEMO_STORAGE.amount)), fromMinor(-toMinor(DEMO_UNMATCHED.amount))].sort());
  });

  it("a line of the earlier invoice billed again in the specification → possible_double_billing", async () => {
    const { earlier, spec } = await docs();
    const [d] = await discrepancies("possible_double_billing");
    expect(d).toBeDefined();
    expect((d!.details as { invoiceId: string; otherInvoiceId: string }).otherInvoiceId).toBe(earlier.id);
    expect((d!.details as { invoiceId: string }).invoiceId).toBe(spec.id);
    const line = (await linesOf(spec.id)).find((l) => l.id === d!.invoiceLineId)!;
    const earlierLines = await linesOf(earlier.id);
    expect(earlierLines.some((l) => l.waybillNorm === line.waybillNorm && l.amount === line.amount && l.serviceName === line.serviceName)).toBe(true);
  });

  it("importing the same file again → «Цей файл уже імпортовано» (same_file); the fixture text is deterministic", async () => {
    const { earlier } = await docs();
    const rows: DemoInvoiceRow[] = (await linesOf(earlier.id))
      .filter((l) => l.lineKind !== "total")
      .map((l) => ({ waybill: l.waybillRaw ?? "", serviceDate: l.chargeDate!, service: l.serviceName!, weightGrams: l.billedWeightGrams, amount: l.amount, currency: l.currency.trim() }));
    const owner = { ...env.ctx(DEMO_FINANCE_OWNER) };
    const res = await checkImport(owner, {
      upload: { kind: "text", text: demoCarrierInvoiceCsv(rows) },
      meta: { carrierCode: "test", accountRef: DEMO_INVOICE_ACCOUNT, documentKind: "invoice", invoiceNumber: earlier.invoiceNumber, invoiceDate: earlier.invoiceDate! },
      mapping: { sheetIndex: 0, headerRow: DEMO_INVOICE_HEADER_ROW, profile: DEMO_INVOICE_PROFILE },
    });
    expect(res.ok).toBe(true);
    expect(res.ok && res.sha256).toBe(earlier.fileSha256);
    expect(res.ok && res.refusal?.code).toBe("same_file");
    expect(rows.map((r) => r.waybill).every((w) => /^TEST\d{10}$/.test(w))).toBe(true);
    expect(rows.some((r) => r.waybill === demoWaybillNumber("#0981") || r.waybill.startsWith("TEST000000"))).toBe(true);
  });
});
