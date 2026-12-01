/**
 * Етап 6, WP5: сервіси рахунків перевізника після імпорту (docs/stage6-design.md §7.3, §7.5, §7.6) через СПРАВЖНІ
 * сервіси й справжній WP4: 4 рівні захисту від повторного імпорту (кожен окремо), ручне зіставлення (CAS, пере-
 * зіставлення, сторно нерозподіленого, `inv:<lineId>:m<n>`), «не наша витрата», дії розбіжностей (лише дозволені),
 * анулювання (наступний документ номера проводить), профілі колонок (версії, підпис), доступ працівника. Дані вигадані.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import { carrierImportProfiles, carrierInvoiceLines, carrierInvoices, financeDiscrepancies, financeEntries, orderExternalWaybills } from "~/db/schema";
import { STAFF } from "../../helpers";
import { discrepancyActionsFor } from "~/modules/finance-import/discrepancy-actions";
import { checkImport, inspectImport, saveImport } from "~/modules/finance-import/import.server";
import { actOnInvoiceDiscrepancy, getCarrierInvoice, ignoreInvoiceLine, matchInvoiceLine, voidCarrierInvoice } from "~/modules/finance-import/invoices.server";
import { listImportProfiles, saveImportProfile } from "~/modules/finance-import/profiles.server";
import { syncOrderFinanceMany } from "~/modules/order-finance/sync.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { G9_RATES } from "../reference/golden/rates";
import type { RefCarrierDocument, RefImportRow } from "../reference/model";
import type { TestEnv } from "../../helpers";
import { activeEntriesWhere, checkInputOf, createShipOrder, csvOfDocument, ctxAt, importDocument, insertRefRates, openImportEnv, TEST_PROFILE, type ShipOrder } from "./helpers";

const T_PAID = "2026-10-05T07:00:00Z";
const T_HANDOVER = "2026-10-05T12:00:00Z";
const AT = "2026-11-11T09:00:00Z";

let env: TestEnv;
const o = new Map<string, ShipOrder>();
const ctx = () => ctxAt(env, AT);

let docSeq = 0;
function doc(invoiceNumber: string, rows: Array<Omit<RefImportRow, "rowNumber" | "service" | "currency"> & Partial<Pick<RefImportRow, "service" | "currency">>>, extra: Partial<RefCarrierDocument> = {}): RefCarrierDocument {
  docSeq++;
  return {
    id: `doc-${docSeq}`,
    carrier: "nova_post",
    accountRef: "",
    invoiceNumber,
    kind: "invoice",
    sha256: "",
    invoiceDate: "2026-10-31",
    total: null,
    importedAt: AT,
    rows: rows.map((r, i) => ({ rowNumber: i + 2, service: "Доставка", currency: "UAH", chargeDate: "2026-10-06", ...r })),
    ...extra,
  };
}

const linesOf = (invoiceId: string) => env.handle.db.select().from(carrierInvoiceLines).where(eq(carrierInvoiceLines.invoiceId, invoiceId));
const discOf = async (invoiceId: string) => (await env.handle.db.select().from(financeDiscrepancies)).filter((d) => (d.details as { invoiceId?: string }).invoiceId === invoiceId);
const activeOrderInv = (orderId: string) => activeEntriesWhere(env.handle.db, and(eq(financeEntries.orderId, orderId), like(financeEntries.idempotencyKey, "inv:%"))!);
const activePeriodOf = async (lineId: string) => activeEntriesWhere(env.handle.db, and(isNull(financeEntries.orderId), eq(financeEntries.sourceType, "invoice_line"), eq(financeEntries.sourceId, lineId))!);

async function saved(input: Parameters<typeof importDocument>[1], opts: Parameters<typeof importDocument>[2] = {}) {
  const { save } = await importDocument(ctx(), input, opts);
  if (save.status !== "saved") throw new Error(`not saved: ${JSON.stringify(save)}`);
  return save;
}

beforeAll(async () => {
  env = await openImportEnv();
  await insertRefRates(env.handle.db, G9_RATES);
  const db = env.handle.db;
  const mk = async (name: string, spec: Parameters<typeof createShipOrder>[1]) => o.set(name, await createShipOrder(db, spec));
  await mk("a", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000301", weightGrams: 1000, estimate: "520.00" }] });
  await mk("b", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000302", weightGrams: 1000, estimate: "500.00" }] });
  await mk("c", { placedAt: T_PAID, handedOverAt: null, waybills: [{ number: "20450000000303", cancelled: true }] });
  await mk("d", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000304", weightGrams: 1000, estimate: "400.00" }] });
  await mk("e", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000307", weightGrams: 1000, estimate: "450.00" }] });
  await mk("f", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000308", weightGrams: 1000, estimate: "460.00" }] });
  await mk("g", { placedAt: T_PAID, handedOverAt: T_HANDOVER, waybills: [{ number: "20450000000309", weightGrams: 1000, estimate: "470.00" }] });
}, 120_000);
afterAll(async () => {
  await env?.close();
});

describe("§7.6 four levels of re-import protection (each separately)", () => {
  const first = () => doc("P-100", [{ number: "20450000000301", amount: "520.00" }, { number: "20450000000302", amount: "505.00" }]);
  let firstDoc: RefCarrierDocument;
  let firstId = "";

  it("(а) the same bytes → «already imported» on step 3 AND on save (nothing written)", async () => {
    firstDoc = first();
    firstId = (await saved({ doc: firstDoc })).invoiceId;
    const before = await env.handle.db.select().from(carrierInvoices);
    const r = await checkImport(ctx(), checkInputOf({ doc: firstDoc }));
    expect(r.ok && r.refusal?.code).toBe("same_file");
    const csv = csvOfDocument(firstDoc);
    const check = await checkImport(ctx(), checkInputOf({ doc: { ...firstDoc, invoiceNumber: "P-100-OTHER" }, csv }));
    // Інший номер у формі, ті самі байти — однаково «вже імпортовано» (sha256 файлу).
    expect(check.ok && check.refusal?.code).toBe("same_file");
    const save = await saveImport(ctx(), { ...checkInputOf({ doc: firstDoc }), operationId: randomUUID(), expectedSha256: check.ok ? check.sha256 : "" });
    expect(save.status).toBe("refused");
    if (save.status === "refused") expect(save.refusal.code).toBe("same_file");
    expect(await env.handle.db.select().from(carrierInvoices)).toHaveLength(before.length);
  });

  it("(б) same number + kind, other bytes → «Замінити новою версією?»; with a reason → version 2, old replaced and reversed", async () => {
    const v2 = { ...firstDoc, rows: [...firstDoc.rows.slice(0, 1), { ...firstDoc.rows[1]!, amount: "510.00" }] };
    const r = await checkImport(ctx(), checkInputOf({ doc: v2 }));
    expect(r.ok && r.refusal?.code).toBe("same_number_kind.invoice");
    const noReason = await checkImport(ctx(), checkInputOf({ doc: v2 }, { replace: { reason: "  " } }));
    expect(noReason.ok && noReason.refusal?.code).toBe("reason_required");
    const oldLines = await linesOf(firstId);
    const save = await saved({ doc: v2 }, { replace: { reason: "Перевізник надіслав виправлений рахунок" } });
    const [oldDoc] = await env.handle.db.select().from(carrierInvoices).where(eq(carrierInvoices.id, firstId));
    const [newDoc] = await env.handle.db.select().from(carrierInvoices).where(eq(carrierInvoices.id, save.invoiceId));
    expect(oldDoc!.status).toBe("replaced");
    expect(oldDoc!.posting).toBe(false);
    expect(newDoc!.version).toBe(2);
    expect(newDoc!.replacesId).toBe(firstId);
    // Записи старих рядків сторновано, нові — проведено (b: 510,00).
    for (const l of oldLines) expect(await activeEntriesWhere(env.handle.db, like(financeEntries.idempotencyKey, `inv:${l.id}:%`))).toEqual([]);
    const b = await activeOrderInv(o.get("b")!.orderId);
    expect(b.map((e) => [e.amount, e.currency.trim()])).toEqual([["-510.00", "UAH"]]);
    firstId = save.invoiceId;
  });

  it("(в) a line is unique by (invoice_id, sheet, row_number); entry keys inv:<lineId>:m<n>; a repeated sync adds nothing", async () => {
    const [line] = await linesOf(firstId);
    const { id: _id, ...copy } = line!;
    await expect(env.handle.db.insert(carrierInvoiceLines).values({ ...copy })).rejects.toThrow();
    const a = await activeOrderInv(o.get("a")!.orderId);
    expect(a).toHaveLength(1);
    const aLine = (await linesOf(firstId)).find((l) => l.orderId === o.get("a")!.orderId)!;
    expect(a[0]!.idempotencyKey).toMatch(new RegExp(`^inv:${aLine.id}:m1(:g\\d+)?$`));
    const count = (await env.handle.db.select().from(financeEntries)).length;
    await env.handle.db.transaction((tx) => syncOrderFinanceMany(tx, SYSTEM_ACTOR, [o.get("a")!.orderId, o.get("b")!.orderId], { now: new Date(AT) }));
    expect((await env.handle.db.select().from(financeEntries)).length).toBe(count);
  });

  it("(г) the same (number, service, amount, currency) in another document → possible_double_billing (not skipped); ≥ 50 % → similar_document blocks", async () => {
    // Один збіг з трьох рядків (< 50 %) — зберігається, рядок не пропускається, розбіжність критична.
    const other = doc("P-200", [{ number: "20450000000301", amount: "520.00" }, { number: "20450000000304", amount: "400.00" }, { number: "20450000000307", amount: "450.00" }]);
    const save = await saved({ doc: other });
    const disc = await discOf(save.invoiceId);
    expect(disc.filter((d) => d.type === "possible_double_billing")).toHaveLength(1);
    expect(disc.find((d) => d.type === "possible_double_billing")!.severity).toBe("critical");
    expect((await linesOf(save.invoiceId)).filter((l) => l.matchStatus === "matched")).toHaveLength(3);
    // Два з двох рядків збігаються з P-200 → «Схоже на той самий документ», збереження заблоковано.
    const similar = doc("P-300", [{ number: "20450000000304", amount: "400.00" }, { number: "20450000000307", amount: "450.00" }]);
    const r = await checkImport(ctx(), checkInputOf({ doc: similar }));
    expect(r.ok && r.refusal?.code).toBe("similar_document");
    if (r.ok) expect(r.refusal?.invoiceId).toBe(save.invoiceId);
    const blocked = await saveImport(ctx(), { ...checkInputOf({ doc: similar }), operationId: randomUUID(), expectedSha256: r.ok ? r.sha256 : "" });
    expect(blocked.status).toBe("refused");
    if (blocked.status === "refused") expect(blocked.refusal.code).toBe("similar_document");
  });

  it("the same operation id twice → «duplicate» (no second document)", async () => {
    const d = doc("P-400", [{ number: "20450000000308", amount: "460.00" }]);
    const op = randomUUID();
    const one = await importDocument(ctx(), { doc: d }, { operationId: op });
    expect(one.save.status).toBe("saved");
    const two = await saveImport(ctx(), { ...checkInputOf({ doc: d }), operationId: op, expectedSha256: one.check.ok ? one.check.sha256 : "" });
    expect(two.status).toBe("duplicate");
    if (two.status === "duplicate" && one.save.status === "saved") expect(two.invoiceId).toBe(one.save.invoiceId);
  });

  it("a file changed between step 3 and step 4 → file_changed", async () => {
    const d = doc("P-500", [{ number: "20450000000309", amount: "470.00" }]);
    const r = await saveImport(ctx(), { ...checkInputOf({ doc: d }), operationId: randomUUID(), expectedSha256: "0".repeat(64) });
    expect(r.status).toBe("refused");
    if (r.status === "refused") expect(r.refusal.code).toBe("file_changed");
  });
});

describe("manual matching, «not our cost», discrepancy actions, void", () => {
  let invoiceId = "";
  const lineByRow = async (row: number) => (await linesOf(invoiceId)).find((l) => l.rowNumber === row)!;

  beforeAll(async () => {
    const d = doc("M-1", [
      { number: "20450000000399", amount: "300.00" }, // row 2: невідомий номер
      { number: "20450000000303", amount: "120.00" }, // row 3: скасована накладна замовлення c
      { number: null, amount: "35.00", service: "Зберігання" }, // row 4: без номера
      { number: "20450000000398", amount: "80.00" }, // row 5: невідомий номер
      { number: "20450000000398", amount: "80.00" }, // row 6: дубль у файлі
    ]);
    invoiceId = (await saved({ doc: d })).invoiceId;
  });

  it("unmatched lines are posted as shipping_unallocated; staff is refused", async () => {
    const l2 = await lineByRow(2);
    expect(l2.matchStatus).toBe("unmatched");
    expect((await activePeriodOf(l2.id)).map((e) => [e.category, e.amount])).toEqual([["shipping_unallocated", "-300.00"]]);
    const staff = ctxAt(env, AT, "production", STAFF);
    await expect(matchInvoiceLine(staff, { lineId: l2.id, order: o.get("d")!.orderNumber, expectedMatchVersion: l2.matchVersion })).rejects.toThrow();
    await expect(getCarrierInvoice(staff, invoiceId)).rejects.toThrow();
  });

  it("«Зіставити із замовленням…»: unallocated reversed, inv:<lineId>:m2 posted for the order, number recorded as the order's external waybill", async () => {
    const l2 = await lineByRow(2);
    const r = await matchInvoiceLine(ctx(), { lineId: l2.id, order: o.get("d")!.orderNumber, expectedMatchVersion: l2.matchVersion, reason: "Переадресоване відправлення" });
    expect(r.matchVersion).toBe(l2.matchVersion + 1);
    const after = await lineByRow(2);
    expect(after.matchStatus).toBe("manual");
    expect(after.orderId).toBe(o.get("d")!.orderId);
    expect(after.externalWaybillId).not.toBeNull();
    expect(await activePeriodOf(l2.id)).toEqual([]);
    const ext = await env.handle.db.select().from(orderExternalWaybills).where(eq(orderExternalWaybills.orderId, o.get("d")!.orderId));
    expect(ext.map((e) => e.numberNorm)).toContain("20450000000399");
    const inv = await activeEntriesWhere(env.handle.db, like(financeEntries.idempotencyKey, `inv:${l2.id}:m2%`));
    expect(inv.map((e) => [e.orderId, e.amount])).toEqual([[o.get("d")!.orderId, "-300.00"]]);
    const disc = (await discOf(invoiceId)).filter((x) => x.invoiceLineId === l2.id && x.type === "unmatched_waybill");
    expect(disc.map((x) => [x.status, x.resolutionCode])).toEqual([["resolved", "matched"]]);
    // Застаріла версія форми → конфлікт, нічого не змінено.
    await expect(matchInvoiceLine(ctx(), { lineId: l2.id, order: o.get("e")!.orderNumber, expectedMatchVersion: l2.matchVersion })).rejects.toThrow();
  });

  it("re-matching to another order reverses the first order's entry and posts once under m3", async () => {
    const l2 = await lineByRow(2);
    await matchInvoiceLine(ctx(), { lineId: l2.id, order: o.get("e")!.orderNumber, expectedMatchVersion: l2.matchVersion });
    const all = await activeEntriesWhere(env.handle.db, like(financeEntries.idempotencyKey, `inv:${l2.id}:%`));
    expect(all.map((e) => [e.orderId, e.idempotencyKey.split(":")[2]])).toEqual([[o.get("e")!.orderId, "m3"]]);
  });

  it("discrepancy actions: only the §7.5 actions of the type; «Прийняти як витрату замовлення» for a cancelled waybill", async () => {
    const l3 = await lineByRow(3);
    expect(l3.orderId).toBeNull();
    const cancelled = (await discOf(invoiceId)).find((d) => d.type === "shipment_cancelled")!;
    expect(cancelled.orderId).toBe(o.get("c")!.orderId);
    expect(discrepancyActionsFor("shipment_cancelled", "open", true)).toContain("accept_as_order_expense");
    await expect(actOnInvoiceDiscrepancy(ctx(), { discrepancyId: cancelled.id, action: "kept_both" })).rejects.toThrow(/actionInvalid/);
    await actOnInvoiceDiscrepancy(ctx(), { discrepancyId: cancelled.id, action: "accept_as_order_expense", expectedVersion: cancelled.version });
    const after = await lineByRow(3);
    expect([after.matchStatus, after.orderId, after.shipmentId]).toEqual(["manual", o.get("c")!.orderId, l3.shipmentId]);
    const [d] = await env.handle.db.select().from(financeDiscrepancies).where(eq(financeDiscrepancies.id, cancelled.id));
    expect([d!.status, d!.resolutionCode]).toEqual(["resolved", "matched"]);
  });

  it("duplicate in file: «Позначити дублем» ignores the line and reverses its entry; «Відкрити знову» reopens the discrepancy", async () => {
    const dup = (await discOf(invoiceId)).find((d) => d.type === "duplicate_in_file")!;
    const lineId = dup.invoiceLineId!;
    expect((await activePeriodOf(lineId)).length).toBe(1);
    await actOnInvoiceDiscrepancy(ctx(), { discrepancyId: dup.id, action: "marked_duplicate", note: "Той самий рядок двічі" });
    const [line] = await env.handle.db.select().from(carrierInvoiceLines).where(eq(carrierInvoiceLines.id, lineId));
    expect(line!.matchStatus).toBe("ignored");
    expect(await activePeriodOf(lineId)).toEqual([]);
    const [resolved] = await env.handle.db.select().from(financeDiscrepancies).where(eq(financeDiscrepancies.id, dup.id));
    expect([resolved!.status, resolved!.resolutionCode]).toEqual(["resolved", "marked_duplicate"]);
    await actOnInvoiceDiscrepancy(ctx(), { discrepancyId: dup.id, action: "reopen" });
    const [reopened] = await env.handle.db.select().from(financeDiscrepancies).where(eq(financeDiscrepancies.id, dup.id));
    expect(reopened!.status).toBe("open");
  });

  it("«Позначити як не нашу витрату»: reason required; the storage line's period entry is reversed", async () => {
    const l4 = await lineByRow(4);
    expect(l4.waybillNorm).toBeNull();
    await expect(ignoreInvoiceLine(ctx(), { lineId: l4.id, reason: "  ", expectedMatchVersion: l4.matchVersion })).rejects.toThrow(/reasonRequired/);
    await ignoreInvoiceLine(ctx(), { lineId: l4.id, reason: "Зберігання чужого вантажу", expectedMatchVersion: l4.matchVersion });
    expect((await lineByRow(4)).matchStatus).toBe("ignored");
    expect(await activePeriodOf(l4.id)).toEqual([]);
  });

  it("void: reason required; every entry of the document reversed, orders resynced; a second void is a no-op", async () => {
    await expect(voidCarrierInvoice(ctx(), { invoiceId, reason: "" })).rejects.toThrow(/reasonRequired/);
    const lineIds = (await linesOf(invoiceId)).map((l) => l.id);
    const r = await voidCarrierInvoice(ctx(), { invoiceId, reason: "Рахунок виставлено помилково" });
    expect(r).toEqual({ voided: true, nextPostingId: null });
    for (const id of lineIds) expect(await activeEntriesWhere(env.handle.db, like(financeEntries.idempotencyKey, `inv:${id}:%`))).toEqual([]);
    const period = await activeEntriesWhere(env.handle.db, and(isNull(financeEntries.orderId), inArray(financeEntries.sourceId, lineIds))!);
    expect(period).toEqual([]);
    // Замовлення e: лишився лише рядок іншого документа (P-200, 450,00) — записи анульованого сторновано.
    expect((await activeOrderInv(o.get("e")!.orderId)).map((e) => [lineIds.includes(e.sourceId ?? ""), e.amount])).toEqual([[false, "-450.00"]]);
    expect(await voidCarrierInvoice(ctx(), { invoiceId, reason: "ще раз" })).toEqual({ voided: false, nextPostingId: null });
    const detail = await getCarrierInvoice(ctx(), invoiceId);
    expect(detail.invoice.status).toBe("voided");
    expect(detail.history.map((h) => h.action)).toContain("void");
  });

  it("void of a posting specification → the invoice of the same number starts posting (one document posts)", async () => {
    const inv = doc("S-1", [{ number: "20450000000309", amount: "470.00" }], { kind: "invoice" });
    const invSave = await saved({ doc: inv });
    const spec = doc("S-1", [{ number: "20450000000309", amount: "475.00" }], { kind: "specification" });
    const specSave = await saved({ doc: spec });
    const rows = await env.handle.db.select().from(carrierInvoices).where(inArray(carrierInvoices.id, [invSave.invoiceId, specSave.invoiceId]));
    expect(Object.fromEntries(rows.map((r) => [r.documentKind, r.posting]))).toEqual({ invoice: false, specification: true });
    expect((await activeOrderInv(o.get("g")!.orderId)).map((e) => e.amount)).toEqual(["-475.00"]);
    const r = await voidCarrierInvoice(ctx(), { invoiceId: specSave.invoiceId, reason: "Специфікацію замінено рахунком" });
    expect(r.nextPostingId).toBe(invSave.invoiceId);
    expect((await activeOrderInv(o.get("g")!.orderId)).map((e) => e.amount)).toEqual(["-470.00"]);
  });
});

describe("column profiles", () => {
  it("save → version 1; the same header again → version 2 (v1 inactive); step 2 applies it by header signature", async () => {
    const d = doc("PR-1", [{ number: "20450000000301", amount: "1.00" }]);
    const upload = { kind: "text" as const, text: csvOfDocument(d) };
    const first = await inspectImport(ctx(), { upload, carrierCode: "nova_post" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.appliedProfile).toBeNull();
    expect(first.profile.decimalSeparator).toBeNull();
    const v1 = await saveImportProfile(ctx(), { carrierCode: "nova_post", name: "Нова пошта — тест", headerCells: first.headerCells, sheet: null, headerRow: 1, config: TEST_PROFILE });
    const v2 = await saveImportProfile(ctx(), { carrierCode: "nova_post", name: "Нова пошта — тест", headerCells: first.headerCells, sheet: null, headerRow: 1, config: { ...TEST_PROFILE, thousandsSeparator: " " } });
    expect([v1.version, v2.version]).toEqual([1, 2]);
    const rows = await env.handle.db.select().from(carrierImportProfiles);
    expect(rows.filter((r) => r.active).map((r) => r.version)).toEqual([2]);
    const again = await inspectImport(ctx(), { upload, carrierCode: "nova_post" });
    expect(again.ok && again.appliedProfile?.version).toBe(2);
    expect(again.ok && again.profile.decimalSeparator).toBe(",");
    expect((await listImportProfiles(ctx(), "nova_post")).length).toBeGreaterThan(0);
    await expect(saveImportProfile(ctxAt(env, AT, "production", STAFF), { carrierCode: "nova_post", name: "x", headerCells: first.headerCells, sheet: null, headerRow: 1, config: TEST_PROFILE })).rejects.toThrow();
    await expect(saveImportProfile(ctx(), { carrierCode: "nova_post", name: "  ", headerCells: first.headerCells, sheet: null, headerRow: 1, config: TEST_PROFILE })).rejects.toThrow(/profileNameRequired/);
  });

  it("the test carrier is offered only in demo", async () => {
    const d = doc("PR-2", [{ number: "TEST0000000001", amount: "1.00" }]);
    const upload = { kind: "text" as const, text: csvOfDocument(d) };
    await expect(inspectImport(ctx(), { upload, carrierCode: "test" })).rejects.toThrow(/carrierInvalid/);
    const demo = await inspectImport(ctxAt(env, AT, "demo"), { upload, carrierCode: "test" });
    expect(demo.ok).toBe(true);
  });
});
