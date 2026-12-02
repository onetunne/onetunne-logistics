/**
 * Етап 6, огляд S5 (R3-04, критичне): одиниця з НЕВІДОМОЮ собівартістю, позначена браком і відремонтована, повертається
 * НЕВІДОМОЮ — ніколи відомим нулем (§6.2: value_open шару браку — визнаний збиток; §6.3: за нулем ремонтуються лише
 * одиниці без шару браку). До виправлення defect_mark створював шар браку з value_open = 0 для невідомих одиниць
 * (`knownValue ?? 0n`), ремонт вносив одиницю у відомий пул за 0.00, а пізніша ручна собівартість проводила
 * inventory_loss без відповідного inventory_gain (completion.server.ts не знав шарів браку).
 * Шляхи: позначка → ремонт / списання / коригування; змішаний вихід (невідома + відома); завершення вартості ДО і ПІСЛЯ
 * ремонту (ручна собівартість «до вже проданих» / «до залишку»); паритет з еталонною моделлю; вартість запасів і COGS.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { businessDate } from "~/lib/periods";
import { completeFxPendingLayers } from "~/modules/costing/fx-pending.server";
import { saveManualCost, type SaveManualCostInput } from "~/modules/costing/manual-costs.server";
import { valueDefectLayers } from "~/modules/costing/completion.server";
import type { CostLayer } from "~/modules/costing/engine";
import { OWNER } from "../../helpers";
import { runCosting, stockValueAt, type CostMovement } from "../reference/model";
import { costState, entriesOf, layersOf, manualRate, move, openCostEnv, order, product, valuationsOf, type CostEnv } from "./db-helpers";
import { dec, Sim } from "./engine-sim";

const ORDER = "00000000-0000-4000-8000-0000000000d1";

describe("engine: defect of units without cost (R3-04)", () => {
  it("(A) opening 10 without cost → defect_mark 1 → defect_repair 1: the unit comes back UNKNOWN (never a known 0.00)", () => {
    const s = new Sim();
    s.apply("opening", { onHandDelta: 10 });
    const mark = s.apply("defect_mark", { onHandDelta: -1, defectiveDelta: 1 });
    expect(mark.valuation).toMatchObject({ value: null, knownQty: 0, unknownQty: 1 });
    expect(mark.effects).toEqual([]);
    // Шар браку без вартості: value_open = null (невідомо), не 0.
    expect(s.layers.filter((l) => l.kind === "defect")).toMatchObject([{ qtyOpen: 1, valueOpen: null, originValuationId: mark.valuation!.id }]);
    const repair = s.apply("defect_repair", { onHandDelta: 1, defectiveDelta: -1 });
    expect(repair.valuation).toMatchObject({ kind: "inflow", qty: 1, knownQty: 0, unknownQty: 1, value: null, valueSource: "none" });
    expect(repair.effects).toEqual([]);
    expect(s.state).toMatchObject({ knownQty: 0, knownValue: 0n, unknownQty: 10, deficitQty: 0 });
    expect(s.c0).toBe(true);
    // Відремонтована одиниця — шар return_without_cost, пов'язаний з оцінкою defect_mark (завершення вартості виходу
    // піде в цей шар, а не в збиток).
    expect(s.layers.filter((l) => l.reason === "return_without_cost")).toMatchObject([{ kind: "unknown", qtyOpen: 1, sourceValuationId: mark.valuation!.id }]);
    expect(s.layers.some((l) => l.kind === "defect")).toBe(false);
    // Наслідок: купівля 10 × 100.00, продаж 11 → 10 без собівартості + 1 за 100.00 (до виправлення: 9 + 2 за 181.82).
    s.apply("receipt_manual", { onHandDelta: 10 }, { valueMinor: "1000.00" });
    const sale = s.apply("consume_sale", { onHandDelta: -11, orderId: ORDER });
    expect(sale.valuation).toMatchObject({ knownQty: 1, unknownQty: 10 });
    expect(dec(sale.valuation!.value)).toBe("100.00");
    expect(s.poolValue).toBe("900.00");
  });

  it("(C) mixed: 1 unknown + 10 × 100.00, defect_mark 2 → loss 100.00; repair 1 → unknown; repair 1 more → +100.00", () => {
    const s = new Sim();
    s.apply("opening", { onHandDelta: 1 });
    s.apply("receipt_manual", { onHandDelta: 10 }, { valueMinor: "1000.00" });
    const mark = s.apply("defect_mark", { onHandDelta: -2, defectiveDelta: 2 });
    expect(mark.valuation).toMatchObject({ knownQty: 1, unknownQty: 1 });
    expect(mark.effects).toEqual([{ type: "inventory_loss", minor: 10000n, lossKind: "defect" }]);
    // Два шари браку: невідомий (null) і відомий (100.00) — вартість відомої одиниці не «розмазується» на невідому.
    expect(s.layers.filter((l) => l.kind === "defect").map((l) => [l.qtyOpen, l.valueOpen])).toEqual(
      expect.arrayContaining([
        [1, null],
        [1, 10000n],
      ]),
    );
    const r1 = s.apply("defect_repair", { onHandDelta: 1, defectiveDelta: -1 });
    // Як вихід бере спершу невідомі: перший ремонт — невідома одиниця (до виправлення: 50.00 «з повітря»).
    expect(r1.valuation).toMatchObject({ value: null, unknownQty: 1, knownQty: 0 });
    expect(r1.effects).toEqual([]);
    expect(s.state).toMatchObject({ knownQty: 9, knownValue: 90000n, unknownQty: 1 });
    const r2 = s.apply("defect_repair", { onHandDelta: 1, defectiveDelta: -1 });
    expect(r2.valuation).toMatchObject({ value: 10000n, knownQty: 1, unknownQty: 0, valueSource: "pool_average" });
    expect(r2.effects).toEqual([{ type: "inventory_gain", minor: 10000n, gainKind: "repair" }]);
    expect(s.state).toMatchObject({ knownQty: 10, knownValue: 100000n, unknownQty: 1 });
    expect(s.c0).toBe(true);
  });

  it("one repair of a known and an unknown unit: known part at its value (+gain), unknown part as an unknown layer", () => {
    const s = new Sim();
    s.apply("opening", { onHandDelta: 1 });
    s.apply("receipt_manual", { onHandDelta: 4 }, { valueMinor: "400.00" });
    s.apply("defect_mark", { onHandDelta: -2, defectiveDelta: 2 });
    const r = s.apply("defect_repair", { onHandDelta: 2, defectiveDelta: -2 });
    expect(r.valuation).toMatchObject({ qty: 2, knownQty: 1, unknownQty: 1, value: 10000n });
    expect(r.effects).toEqual([{ type: "inventory_gain", minor: 10000n, gainKind: "repair" }]);
    expect(s.state).toMatchObject({ knownQty: 4, knownValue: 40000n, unknownQty: 1 });
    expect(s.c0).toBe(true);
  });

  it("write-off and adjustment close unknown defect layers without value; units without any defect layer repair at zero", () => {
    const s = new Sim();
    s.apply("opening", { onHandDelta: 5 });
    s.apply("defect_mark", { onHandDelta: -3, defectiveDelta: 3 });
    const wo = s.apply("defect_writeoff", { defectiveDelta: -1 });
    expect(wo.effects).toEqual([]);
    expect(wo.valuation!.details).toMatchObject({ defectClosedQty: 1 });
    const adj = s.apply("adjustment", { defectiveDelta: -1 });
    expect(adj.valuation!.details).toMatchObject({ defectClosedQty: 1 });
    const r = s.apply("defect_repair", { onHandDelta: 1, defectiveDelta: -1 });
    expect(r.valuation).toMatchObject({ value: null, unknownQty: 1 });
    expect(s.layers.some((l) => l.kind === "defect")).toBe(false);
    // Брак виробництва (без шару браку) — ремонт за нулем, як і раніше (§6.3).
    const p = new Sim();
    p.apply("receipt_production", { onHandDelta: 1, defectiveDelta: 1 }, { valueMinor: "200.00" });
    const pr = p.apply("defect_repair", { onHandDelta: 1, defectiveDelta: -1 });
    expect(pr.valuation).toMatchObject({ value: 0n, knownQty: 1, unknownQty: 0, valueSource: "zero" });
    expect(p.c0).toBe(true);
  });

  it("owner standard on the mark date values the drawn units: the defect layer is known (loss + gain)", () => {
    const s = new Sim();
    s.apply("opening", { onHandDelta: 3 });
    const std = { minor: 5000n, source: "owner_standard" as const, costId: "c1" };
    const mark = s.apply("defect_mark", { onHandDelta: -1, defectiveDelta: 1 }, { standard: std });
    expect(mark.effects).toEqual([{ type: "inventory_loss", minor: 5000n, lossKind: "defect" }]);
    const r = s.apply("defect_repair", { onHandDelta: 1, defectiveDelta: -1 });
    expect(r.effects).toEqual([{ type: "inventory_gain", minor: 5000n, gainKind: "repair" }]);
    expect(s.state).toMatchObject({ knownQty: 1, knownValue: 5000n, unknownQty: 2 });
  });
});

describe("completion values the defect layer of a defect_mark outflow (valueDefectLayers)", () => {
  const layer = (over: Partial<CostLayer>): CostLayer => ({
    id: "x",
    kind: "defect",
    reason: "defect_mark",
    qtyIn: 1,
    qtyOpen: 1,
    valueOpen: null,
    pendingUnitCost: null,
    pendingCurrency: null,
    sourceValuationId: null,
    originValuationId: "M",
    createdSeq: 5,
    closed: false,
    ...over,
  });
  const mark = { details: { movementType: "defect_mark" } };
  const ids = () => {
    let n = 0;
    return () => `N${++n}`;
  };

  it("all open unknown units completed → the layer becomes known; partial → merged into the known layer of the same mark", () => {
    const a = [layer({ id: "U", qtyIn: 2, qtyOpen: 2 })];
    const touched = new Set<string>();
    expect(valueDefectLayers(a, new Map([["M", [{ sale: mark, qty: 2, value: 20000n }]]]), 1n, touched, ids())).toEqual([]);
    expect(a[0]).toMatchObject({ qtyOpen: 2, valueOpen: 20000n });
    expect([...touched]).toEqual(["U"]);

    const b = [layer({ id: "U", qtyIn: 3, qtyOpen: 3 }), layer({ id: "K", qtyIn: 1, qtyOpen: 1, valueOpen: 7000n })];
    valueDefectLayers(b, new Map([["M", [{ sale: mark, qty: 2, value: 20000n }]]]), 1n, new Set(), ids());
    expect(b.find((l) => l.id === "U")).toMatchObject({ qtyOpen: 1, valueOpen: null });
    expect(b.find((l) => l.id === "K")).toMatchObject({ qtyIn: 3, qtyOpen: 3, valueOpen: 27000n });
  });

  it("partial without a known layer → a new known layer with the same created_seq; written-off units stay a loss", () => {
    const c = [layer({ id: "U", qtyIn: 3, qtyOpen: 3 })];
    const created = valueDefectLayers(c, new Map([["M", [{ sale: mark, qty: 1, value: 10000n }]]]), 1n, new Set(), ids());
    expect(created).toMatchObject([{ id: "N1", kind: "defect", qtyIn: 1, qtyOpen: 1, valueOpen: 10000n, originValuationId: "M", createdSeq: 5 }]);
    expect(c[0]).toMatchObject({ qtyOpen: 2, valueOpen: null });
    // 3 одиниці завершено, у браку лише 1 (2 списано) → шар отримує частку 1 / 3.
    const d = [layer({ id: "U", qtyIn: 3, qtyOpen: 1 })];
    valueDefectLayers(d, new Map([["M", [{ sale: mark, qty: 3, value: 30000n }]]]), 1n, new Set(), ids());
    expect(d[0]).toMatchObject({ qtyOpen: 1, valueOpen: 10000n });
    // Продаж (не defect_mark) шарів браку не чіпає.
    const e = [layer({ id: "U" })];
    valueDefectLayers(e, new Map([["M", [{ sale: { details: { movementType: "consume_sale" } }, qty: 1, value: 100n }]]]), 1n, new Set(), ids());
    expect(e[0]!.valueOpen).toBeNull();
  });
});

describe("reference model parity (R3-04)", () => {
  it("(A) opening → mark → repair → receipt → sale 11: 10 units without cost + 1 at 100.00; no inventory_gain at 0", () => {
    const moves: CostMovement[] = [
      { kind: "opening", id: "op", date: "2026-09-01", qty: 10 },
      { kind: "outflow", id: "dm", date: "2026-09-02", qty: 1, reason: "defect_mark" },
      { kind: "defect_repair", id: "dr", date: "2026-09-03", qty: 1 },
      { kind: "receipt", id: "r", date: "2026-09-04", good: 10, unitCost: "100.00" },
      { kind: "outflow", id: "s", date: "2026-09-05", qty: 11, reason: "sale", orderId: "o1" },
    ];
    const r = runCosting(moves);
    const repair = r.valuations.find((v) => v.movementId === "dr")!;
    expect(repair).toMatchObject({ knownQty: 0, unknownQty: 1, value: 0n });
    expect(stockValueAt(r.valuations, "2026-09-03")).toEqual({ knownValue: "0.00", knownQty: 0, unknownQty: 10, deficitQty: 0 });
    const sale = r.valuations.find((v) => v.movementId === "s")!;
    expect(sale).toMatchObject({ knownQty: 1, unknownQty: 10, value: 10000n });
    expect(r.effects.filter((e) => e.category === "inventory_gain")).toEqual([]);
  });

  it("(B) repair BEFORE the owner cost (to sold + to stock): pool 10 / 1000.00, no loss for the repaired unit", () => {
    const r = runCosting([
      { kind: "opening", id: "op", date: "2026-09-01", qty: 10 },
      { kind: "outflow", id: "dm", date: "2026-09-02", qty: 1, reason: "defect_mark" },
      { kind: "defect_repair", id: "dr", date: "2026-09-03", qty: 1 },
      { kind: "completion", id: "c", date: "2026-09-04", unitCost: "100.00", effectiveFrom: "2026-09-01", toStock: true, toSold: true },
    ]);
    expect(r.state).toMatchObject({ knownQty: 10, knownValue: 100000n, unknownQty: 0 });
    expect(r.effects.filter((e) => e.category === "inventory_loss" || e.category === "inventory_gain")).toEqual([]);
  });

  it("(B2) owner cost BETWEEN the mark and the repair: loss −100.00, repair gain +100.00, pool 10 / 1000.00", () => {
    const r = runCosting([
      { kind: "opening", id: "op", date: "2026-09-01", qty: 10 },
      { kind: "outflow", id: "dm", date: "2026-09-02", qty: 1, reason: "defect_mark" },
      { kind: "completion", id: "c", date: "2026-09-03", unitCost: "100.00", effectiveFrom: "2026-09-01", toStock: true, toSold: true },
      { kind: "defect_repair", id: "dr", date: "2026-09-04", qty: 1 },
    ]);
    expect(r.state).toMatchObject({ knownQty: 10, knownValue: 100000n, unknownQty: 0 });
    expect(r.effects.filter((e) => e.category === "inventory_loss").map((e) => e.amount)).toEqual([-10000n]);
    expect(r.effects.filter((e) => e.category === "inventory_gain").map((e) => e.amount)).toEqual([10000n]);
  });
});

describe("DB: real applyMovements + saveManualCost (R3-04)", () => {
  let env: CostEnv;
  beforeAll(async () => {
    env = await openCostEnv();
  });
  afterAll(async () => {
    await env.close();
  });
  const today = () => businessDate(new Date());
  const costInput = (stockItemId: string, extra: Partial<SaveManualCostInput> = {}): SaveManualCostInput => ({
    operationId: randomUUID(),
    target: { kind: "stockItems", stockItemIds: [stockItemId] },
    unitCost: "100.00",
    currency: "UAH",
    effectiveFrom: today(),
    applyToStock: true,
    applyToSold: true,
    ...extra,
  });
  const lossAndGain = async (stockItemId: string) =>
    (await entriesOf(env.db, { stockItemId }))
      .filter((e) => e.category === "inventory_loss" || e.category === "inventory_gain")
      .map((e) => [e.category, e.amount]);

  it("(B) opening 10 → mark 1 → repair 1 → manual cost 100.00 (stock + sold): pool 10 / 1000.00, no loss; COGS of 10 = 1000.00", async () => {
    const p = await product(env.db);
    await move(env.db, { stockItemId: p.stockItemId, type: "opening", onHandDelta: 10, idempotencyKey: `opening:r304b:${p.stockItemId}` });
    await move(env.db, { stockItemId: p.stockItemId, type: "defect_mark", onHandDelta: -1, defectiveDelta: 1, reason: "damaged_in_warehouse" });
    await move(env.db, { stockItemId: p.stockItemId, type: "defect_repair", onHandDelta: 1, defectiveDelta: -1, reason: "repaired" });
    const afterRepair = await costState(env.db, p.stockItemId);
    expect([afterRepair!.knownQty, afterRepair!.knownValue, afterRepair!.unknownQty]).toEqual([0, "0.00", 10]);
    const mark = (await valuationsOf(env.db, p.stockItemId)).find((v) => v.kind === "outflow")!;
    expect((await layersOf(env.db, p.stockItemId)).filter((l) => l.reason === "return_without_cost")).toMatchObject([{ qtyIn: 1, qtyOpen: 1, sourceValuationId: mark.id }]);
    await saveManualCost(env.ctx(OWNER), costInput(p.stockItemId));
    const s = await costState(env.db, p.stockItemId);
    expect([s!.knownQty, s!.knownValue, s!.unknownQty]).toEqual([10, "1000.00", 0]);
    // Відремонтована одиниця на полиці — жодного збитку (до виправлення: inventory_loss −100.00 без доходу).
    expect(await lossAndGain(p.stockItemId)).toEqual([]);
    const o = await order(env.db, p.variantId, 10);
    await move(env.db, { stockItemId: p.stockItemId, type: "consume_sale", onHandDelta: -10, orderId: o.orderId, orderLineItemId: o.lineId });
    const sale = (await valuationsOf(env.db, p.stockItemId)).filter((v) => v.kind === "outflow").at(-1)!;
    expect([sale.value, sale.knownQty, sale.unknownQty]).toEqual(["1000.00", 10, 0]);
  });

  it("(B2) manual cost BETWEEN mark and repair: loss −100.00 at the cost save, repair +100.00, pool 10 / 1000.00", async () => {
    const p = await product(env.db);
    await move(env.db, { stockItemId: p.stockItemId, type: "opening", onHandDelta: 10, idempotencyKey: `opening:r304b2:${p.stockItemId}` });
    await move(env.db, { stockItemId: p.stockItemId, type: "defect_mark", onHandDelta: -1, defectiveDelta: 1, reason: "damaged_in_warehouse" });
    await saveManualCost(env.ctx(OWNER), costInput(p.stockItemId));
    expect((await layersOf(env.db, p.stockItemId)).filter((l) => l.kind === "defect")).toMatchObject([{ qtyOpen: 1, valueOpen: "100.00" }]);
    await move(env.db, { stockItemId: p.stockItemId, type: "defect_repair", onHandDelta: 1, defectiveDelta: -1, reason: "repaired" });
    const s = await costState(env.db, p.stockItemId);
    expect([s!.knownQty, s!.knownValue, s!.unknownQty]).toEqual([10, "1000.00", 0]);
    expect(await lossAndGain(p.stockItemId)).toEqual([
      ["inventory_loss", "-100.00"],
      ["inventory_gain", "100.00"],
    ]);
  });

  it("fx_pending: receipt 2 × 10.00 EUR without a rate → mark 1 → rate arrives: loss 485.00 and the defect layer valued → repair +485.00", async () => {
    await env.db.execute(sql`delete from fx_rates where currency = 'EUR'`);
    const p = await product(env.db);
    await move(env.db, { stockItemId: p.stockItemId, type: "receipt_manual", onHandDelta: 2, unitCost: "10.00", costCurrency: "EUR", reason: "purchase" });
    await move(env.db, { stockItemId: p.stockItemId, type: "defect_mark", onHandDelta: -1, defectiveDelta: 1, reason: "damaged_in_warehouse" });
    expect((await layersOf(env.db, p.stockItemId)).filter((l) => l.kind === "defect")).toMatchObject([{ qtyOpen: 1, valueOpen: null }]);
    await manualRate(env.db, "EUR", today(), "48.5000");
    await env.db.transaction((tx) => completeFxPendingLayers(tx, SYSTEM_ACTOR, { currency: "EUR" }));
    expect((await layersOf(env.db, p.stockItemId)).filter((l) => l.kind === "defect")).toMatchObject([{ qtyOpen: 1, valueOpen: "485.00" }]);
    await move(env.db, { stockItemId: p.stockItemId, type: "defect_repair", onHandDelta: 1, defectiveDelta: -1, reason: "repaired" });
    const s = await costState(env.db, p.stockItemId);
    expect([s!.knownQty, s!.knownValue, s!.unknownQty]).toEqual([2, "970.00", 0]);
    expect(await lossAndGain(p.stockItemId)).toEqual([
      ["inventory_loss", "-485.00"],
      ["inventory_gain", "485.00"],
    ]);
  });

  it("mark 3 → write-off 1 → manual cost → repair 2: loss 300.00 at completion, gain 200.00 at repair (net = the written-off unit)", async () => {
    const p = await product(env.db);
    await move(env.db, { stockItemId: p.stockItemId, type: "opening", onHandDelta: 5, idempotencyKey: `opening:r304c:${p.stockItemId}` });
    await move(env.db, { stockItemId: p.stockItemId, type: "defect_mark", onHandDelta: -3, defectiveDelta: 3, reason: "damaged_in_warehouse" });
    await move(env.db, { stockItemId: p.stockItemId, type: "defect_writeoff", defectiveDelta: -1, reason: "scrapped" });
    await saveManualCost(env.ctx(OWNER), costInput(p.stockItemId));
    await move(env.db, { stockItemId: p.stockItemId, type: "defect_repair", onHandDelta: 2, defectiveDelta: -2, reason: "repaired" });
    const s = await costState(env.db, p.stockItemId);
    expect([s!.knownQty, s!.knownValue, s!.unknownQty]).toEqual([4, "400.00", 0]);
    expect(await lossAndGain(p.stockItemId)).toEqual([
      ["inventory_loss", "-300.00"],
      ["inventory_gain", "200.00"],
    ]);
  });
});
