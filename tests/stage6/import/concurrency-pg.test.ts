/**
 * Етап 6, WP5: паралельність імпорту рахунків перевізника на справжньому PostgreSQL (docs/stage6-design.md §7.6, §17.8,
 * §20.3; лише з TEST_DATABASE_URL — власна тимчасова база файла):
 * - два одночасні збереження ТОГО САМОГО файла → рівно одне збережено, друге — локалізоване «вже імпортовано» /
 *   «саме зберігається» (FINANCE_IMPORT_LOCK + унікальні індекси), без дублів рядків і записів;
 * - той самий номер і вид, різні байти, паралельно → одне збережено, друге — «Замінити новою версією?»;
 * - рахунок і специфікація того самого номера паралельно → проводить рівно один документ (специфікація);
 * - два паралельні ручні зіставлення того самого рядка (та сама match_version) → одне виграє, друге — конфлікт;
 *   запис замовлення проведено один раз.
 * Дані вигадані.
 */
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { carrierInvoiceLines, carrierInvoices, financeEntries } from "~/db/schema";
import { translate } from "~/i18n";
import { checkImport, saveImport, type SaveImportResult } from "~/modules/finance-import/import.server";
import { matchInvoiceLine } from "~/modules/finance-import/invoices.server";
import { G9_RATES } from "../reference/golden/rates";
import type { RefCarrierDocument } from "../reference/model";
import type { TestEnv } from "../../helpers";
import { activeEntriesWhere, checkInputOf, createShipOrder, ctxAt, insertRefRates, openImportEnv, type ShipOrder } from "./helpers";

const T_PAID = "2026-10-05T07:00:00Z";
const T_HANDOVER = "2026-10-05T12:00:00Z";
const AT = "2026-11-11T09:00:00Z";

function doc(invoiceNumber: string, kind: RefCarrierDocument["kind"], rows: Array<{ number: string | null; amount: string }>): RefCarrierDocument {
  return {
    id: invoiceNumber,
    carrier: "nova_post",
    accountRef: "",
    invoiceNumber,
    kind,
    sha256: "",
    invoiceDate: "2026-10-31",
    total: null,
    importedAt: AT,
    rows: rows.map((r, i) => ({ rowNumber: i + 2, number: r.number, service: "Доставка", amount: r.amount, currency: "UAH", chargeDate: "2026-10-06" })),
  };
}

describe.skipIf(!process.env.TEST_DATABASE_URL)("PostgreSQL: carrier invoice import concurrency", () => {
  let env: TestEnv;
  const o = new Map<string, ShipOrder>();
  const ctx = () => ctxAt(env, AT);

  async function saveTwice(a: RefCarrierDocument, b: RefCarrierDocument): Promise<SaveImportResult[]> {
    const ca = await checkImport(ctx(), checkInputOf({ doc: a }));
    const cb = await checkImport(ctx(), checkInputOf({ doc: b }));
    if (!ca.ok || !cb.ok) throw new Error("check failed");
    expect(ca.refusal).toBeNull();
    expect(cb.refusal).toBeNull();
    const runs = await Promise.allSettled([
      saveImport(ctx(), { ...checkInputOf({ doc: a }), operationId: randomUUID(), expectedSha256: ca.sha256 }),
      saveImport(ctx(), { ...checkInputOf({ doc: b }), operationId: randomUUID(), expectedSha256: cb.sha256 }),
    ]);
    for (const r of runs) expect(r.status, r.status === "rejected" ? String((r as PromiseRejectedResult).reason) : "").toBe("fulfilled");
    return runs.map((r) => (r as PromiseFulfilledResult<SaveImportResult>).value);
  }

  beforeAll(async () => {
    env = await openImportEnv();
    await insertRefRates(env.handle.db, G9_RATES);
    const mk = async (name: string, number: string, estimate: string) =>
      o.set(name, await createShipOrder(env.handle.db, { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number, weightGrams: 1000, estimate }] }));
    await mk("a", "20450000000501", "520.00");
    await mk("b", "20450000000502", "500.00");
    await mk("c", "20450000000503", "400.00");
    await mk("d", "20450000000504", "450.00");
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("two parallel saves of the same file → exactly one saved, the other gets a localized duplicate refusal; no duplicate lines or entries", async () => {
    const d = doc("C-1", "invoice", [{ number: "20450000000501", amount: "520.00" }, { number: null, amount: "35.00" }]);
    const results = await saveTwice(d, d);
    const savedOnes = results.filter((r) => r.status === "saved");
    expect(savedOnes).toHaveLength(1);
    const other = results.find((r) => r.status !== "saved")!;
    expect(other.status).toBe("refused");
    if (other.status === "refused") {
      expect(["same_file", "concurrent_save", "same_number_kind.invoice"]).toContain(other.refusal.code);
      const text = translate("uk", `financeShipping.refusal.${other.refusal.code}`, { at: "—", number: "C-1", lines: 2 });
      expect(text).not.toContain("financeShipping.");
    }
    const docs = await env.handle.db.select().from(carrierInvoices).where(eq(carrierInvoices.invoiceNumber, "C-1"));
    expect(docs).toHaveLength(1);
    const lines = await env.handle.db.select().from(carrierInvoiceLines).where(eq(carrierInvoiceLines.invoiceId, docs[0]!.id));
    expect(lines).toHaveLength(2);
    const all = await env.handle.db.select({ key: financeEntries.idempotencyKey }).from(financeEntries);
    expect(new Set(all.map((e) => e.key)).size).toBe(all.length);
    const a = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, o.get("a")!.orderId), like(financeEntries.idempotencyKey, "inv:%"))!);
    expect(a.map((e) => e.amount)).toEqual(["-520.00"]);
  });

  it("same number and kind with different bytes in parallel → one saved, the other «already imported — replace?»", async () => {
    const one = doc("C-2", "invoice", [{ number: "20450000000502", amount: "500.00" }]);
    const two = doc("C-2", "invoice", [{ number: "20450000000502", amount: "501.00" }]);
    const results = await saveTwice(one, two);
    expect(results.filter((r) => r.status === "saved")).toHaveLength(1);
    const other = results.find((r) => r.status !== "saved")!;
    expect(other.status).toBe("refused");
    if (other.status === "refused") expect(["same_number_kind.invoice", "concurrent_save"]).toContain(other.refusal.code);
    const docs = await env.handle.db.select().from(carrierInvoices).where(eq(carrierInvoices.invoiceNumber, "C-2"));
    expect(docs.filter((x) => x.status === "active")).toHaveLength(1);
    const b = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, o.get("b")!.orderId), like(financeEntries.idempotencyKey, "inv:%"))!);
    expect(b).toHaveLength(1);
  });

  it("invoice and specification of one number in parallel → exactly one document posts (the specification), entries posted once", async () => {
    const inv = doc("C-3", "invoice", [{ number: "20450000000503", amount: "400.00" }]);
    const spec = doc("C-3", "specification", [{ number: "20450000000503", amount: "405.00" }]);
    const results = await saveTwice(inv, spec);
    expect(results.map((r) => r.status).sort()).toEqual(["saved", "saved"]);
    const docs = await env.handle.db.select().from(carrierInvoices).where(eq(carrierInvoices.invoiceNumber, "C-3"));
    expect(Object.fromEntries(docs.map((x) => [x.documentKind, x.posting]))).toEqual({ invoice: false, specification: true });
    const c = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, o.get("c")!.orderId), like(financeEntries.idempotencyKey, "inv:%"))!);
    expect(c.map((e) => e.amount)).toEqual(["-405.00"]);
  });

  it("two parallel manual matches of one line (same match_version) → one wins, the other conflicts; the order entry is posted once", async () => {
    const d = doc("C-4", "invoice", [{ number: "20450000000599", amount: "300.00" }]);
    const [r] = await saveTwice(d, doc("C-5", "invoice", [{ number: "20450000000598", amount: "10.00" }]));
    if (!r || r.status !== "saved") throw new Error("not saved");
    const [line] = await env.handle.db.select().from(carrierInvoiceLines).where(eq(carrierInvoiceLines.invoiceId, r.invoiceId));
    expect(line!.matchStatus).toBe("unmatched");
    const runs = await Promise.allSettled([
      matchInvoiceLine(ctx(), { lineId: line!.id, order: o.get("c")!.orderNumber, expectedMatchVersion: line!.matchVersion }),
      matchInvoiceLine(ctx(), { lineId: line!.id, order: o.get("d")!.orderNumber, expectedMatchVersion: line!.matchVersion }),
    ]);
    expect(runs.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const rejected = runs.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect(String(rejected.reason)).toMatch(/conflict/i);
    const [after] = await env.handle.db.select().from(carrierInvoiceLines).where(eq(carrierInvoiceLines.id, line!.id));
    expect(after!.matchVersion).toBe(line!.matchVersion + 1);
    const entries = await activeEntriesWhere(env.handle.db, like(financeEntries.idempotencyKey, `inv:${line!.id}:%`));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.orderId).toBe(after!.orderId);
    const unallocated = await activeEntriesWhere(env.handle.db, and(eq(financeEntries.sourceId, line!.id), eq(financeEntries.category, "shipping_unallocated"))!);
    expect(unallocated).toEqual([]);
  });
});
