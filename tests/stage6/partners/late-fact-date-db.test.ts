/**
 * Етап 6, S5 (R5-18): дата коригування винагороди за факт, прочитаний із запізненням. Різниця «бажана − Σ подій»,
 * яку дав факт, не новіший за останню подію партнера (повернення ДО визнання, прочитане пізно; спір, вирішений раніше за
 * рішення власника), НІКОЛИ не датується «сьогодні» (інший — можливо, закритий — місяць і інший курс, ніж коригування
 * виручки WP4): продаж до визнання → дата визнання з is_late_completion (R3, як WP4 plan.ts saleEntries); інакше —
 * max(дата факту, дата визнання) (R2, §3.3).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { syncOrderFinance } from "~/modules/order-finance/sync.server";
import { setOrderAttribution } from "~/modules/partners/partners.server";
import { lateFactDate } from "~/modules/partners/sync.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { addDispute, addSale, entriesOf, eventsOf, g1Order, handOver, makePartner, ownerCtx, recognize, sync } from "./helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv({ seed: false });
});
afterAll(async () => {
  await env.close();
});

const recognized = (on: string) => ({ finance: { state: "recognized" as const, recognizedOn: on, recognizedAt: new Date(`${on}T10:00:00Z`), newlyRecognized: true } });

describe("R5-18 — commission adjustment for a late-read fact", () => {
  it("reviewer scenario (real WP4 path): refund before handover read on 02.12 → adjustment −4,50 dated 05.10 (late completion, fx 05.10), not 02.12", async () => {
    await makePartner(env, { codes: [{ source: "discount_code", code: "LATEREF" }] });
    const o = await g1Order(env, "LATEREF", { status: "paid" });
    await handOver(env, o, "2026-10-05");
    expect((await eventsOf(env.handle.db, o)).map((e) => [e.n, e.kind, e.amount, e.recognizedOn])).toEqual([[1, "accrual", "11.70", "2026-10-05"]]);
    // Повернення відбулося 05.10 08:00Z (до передачі о 10:00Z), але прочитане з Shopify лише 02.12.
    await addSale(env.handle.db, o, { kind: "refund", lineType: "PRODUCT", total: "-45.00", happenedAt: "2026-10-05T08:00:00Z" });
    await env.handle.db.transaction((tx) => syncOrderFinance(tx, SYSTEM_ACTOR, o, { now: new Date("2026-12-02T10:00:00Z") }));
    const evs = await eventsOf(env.handle.db, o);
    expect(evs.map((e) => [e.n, e.kind, e.amount, e.recognizedOn, e.holdUntil])).toEqual([
      [1, "accrual", "11.70", "2026-10-05", "2026-11-04"],
      [2, "adjustment", "-4.50", "2026-10-05", null],
    ]);
    const pc = (await entriesOf(env.handle.db, o)).filter((e) => e.category === "partner_commission");
    expect(pc.map((e) => [e.amount, e.recognizedOn, e.fxOn, e.isLateCompletion])).toEqual([
      ["-11.70", "2026-10-05", "2026-10-05", false],
      ["4.50", "2026-10-05", "2026-10-05", true],
    ]);
  });

  it("a post-recognition return read after a later event (owner restored the attribution 25.11) is dated by its own date, not today", async () => {
    await makePartner(env, { codes: [{ source: "discount_code", code: "LATEOLD" }] });
    const o = await g1Order(env, "LATEOLD");
    await recognize(env, o, "2026-10-05");
    await sync(env, o, recognized("2026-10-05"));
    await setOrderAttribution(ownerCtx(env, "2026-11-20T10:00:00Z"), { orderId: o, mode: "manual", partnerId: null, reason: "Помилка" });
    await setOrderAttribution(ownerCtx(env, "2026-11-25T10:00:00Z"), { orderId: o, mode: "auto", reason: "Повернути" });
    // Повернення 10.10 (після визнання), прочитане пізно (28.11): усі факти старіші за останню подію (25.11).
    await addSale(env.handle.db, o, { kind: "return", lineType: "PRODUCT", total: "-27.00", happenedAt: "2026-10-10T09:00:00Z" });
    await sync(env, o, { now: new Date("2026-11-28T10:00:00Z") });
    expect((await eventsOf(env.handle.db, o)).map((e) => [e.n, e.kind, e.amount, e.recognizedOn])).toEqual([
      [1, "accrual", "11.70", "2026-10-05"],
      [2, "cancellation", "-11.70", "2026-11-20"],
      [3, "adjustment", "11.70", "2026-11-25"],
      [4, "adjustment", "-2.70", "2026-10-10"],
    ]);
    expect((await entriesOf(env.handle.db, o))[3]).toMatchObject({ amount: "2.70", recognizedOn: "2026-10-10", fxOn: "2026-10-10", isLateCompletion: false });
  });

  it("an owner's earlier decision does not date a later-read dispute decided before it (decision counts only on its day)", async () => {
    const p = await makePartner(env, { codes: [{ source: "discount_code", code: "LATEDEC" }] });
    const o = await g1Order(env, "LATEDEC");
    await recognize(env, o, "2026-10-05");
    await sync(env, o, recognized("2026-10-05"));
    // Власник підтверджує того самого партнера 20.11 (ті самі умови → подій немає).
    await setOrderAttribution(ownerCtx(env, "2026-11-20T10:00:00Z"), { orderId: o, mode: "manual", partnerId: p, reason: "Підтверджено" });
    expect(await eventsOf(env.handle.db, o)).toHaveLength(1);
    // Програний спір, вирішений 15.11, прочитаний 28.11 → коригування датою рішення спору, не рішення власника (20.11).
    await addDispute(env.handle.db, o, { outcome: "lost", amount: "129.00", recovered: "0.00", decidedOn: "2026-11-15" });
    await sync(env, o, { now: new Date("2026-11-28T10:00:00Z") });
    expect((await eventsOf(env.handle.db, o))[1]).toMatchObject({ kind: "cancellation", amount: "-11.70", recognizedOn: "2026-11-15" });
  });

  it("lateFactDate: pre-recognition facts → recognition date + late; post-recognition → own date; equal dates → R2 wins; disputes without loss ignored", () => {
    const base = { recognizedOn: "2026-10-05", recognizedAt: new Date("2026-10-05T10:00:00Z"), disputes: [], confirmed: false };
    expect(lateFactDate({ ...base, sales: [{ happenedAt: new Date("2026-10-05T07:00:00Z") }, { happenedAt: new Date("2026-10-05T08:00:00Z") }] })).toEqual({ date: "2026-10-05", late: true });
    expect(lateFactDate({ ...base, sales: [{ happenedAt: new Date("2026-10-05T07:00:00Z") }, { happenedAt: new Date("2026-10-12T08:00:00Z") }] })).toEqual({ date: "2026-10-12", late: false });
    expect(lateFactDate({ ...base, sales: [{ happenedAt: new Date("2026-10-05T07:00:00Z") }, { happenedAt: new Date("2026-10-05T12:00:00Z") }] })).toEqual({ date: "2026-10-05", late: false });
    expect(
      lateFactDate({
        ...base,
        sales: [{ happenedAt: new Date("2026-10-05T07:00:00Z") }],
        disputes: [
          { outcome: "won", decidedOn: "2026-11-30", statusChangedAt: null, firstSeenAt: new Date("2026-11-30T10:00:00Z") },
          { outcome: "lost", decidedOn: null, statusChangedAt: new Date("2026-11-03T10:00:00Z"), firstSeenAt: new Date("2026-11-01T10:00:00Z") },
        ],
      }),
    ).toEqual({ date: "2026-11-03", late: false });
    expect(lateFactDate({ ...base, sales: [], confirmed: true })).toEqual({ date: "2026-10-05", late: true });
  });
});
