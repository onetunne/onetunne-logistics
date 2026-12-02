/**
 * Етап 6, WP12b (крок S3), §20.3 на СПРАВЖНЬОМУ PostgreSQL 16:
 *  - закриття місяця (WP6 closeMonth → WP8 buildReportData → знімки) ПАРАЛЕЛЬНО з проведеннями, датованими цим місяцем,
 *    з різних пакетів: ручна витрата (WP6), обмін валюти (WP1), ручний chargeback замовлення (WP4), новий рядок рахунку
 *    перевізника замовлення місяця + синхронізація (WP4, пізнє завершення) — кожне або до закриття (тоді воно в знімку), або
 *    відмова «місяць закрито», або пізній запис датою проведення, НІКОЛИ не тихо в закритий місяць: знімок місяця = живий
 *    перерахунок того самого місяця після всіх операцій (курси не змінювались);
 *  - два паралельні закриття одного місяця → одне закриття, решта — «уже закрито»; знімки — по одному на валюту показу;
 *  - гонка знімків: 6 паралельних збережень того самого звіту → версії 1…6 без повторів;
 *  - знімок і довга паралельна транзакція проведення: знімок не бачить незафіксованого запису, а перерахунок після фіксації
 *    дає інший хеш даних — «змінено після формування» виявляється порівнянням із перерахунком.
 * Лише з TEST_DATABASE_URL (на PGlite пропускається).
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { carrierInvoiceLines, carrierInvoices, financeEntries, financeReportSnapshots } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { createExpense } from "~/modules/expenses/expenses.server";
import { buildReportData } from "~/modules/finance-analytics/report-data.server";
import { loadLivePnlTotal, loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { summarizePart } from "~/modules/finance-analytics/pnl-part";
import { postEntries } from "~/modules/finance/core/entries.server";
import { saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { saveReportSnapshot } from "~/modules/finance/core/snapshots.server";
import { closeMonth, confirmItemEntries, confirmMonthItems } from "~/modules/finance/periods/periods.server";
import { CONFIRM_ITEMS } from "~/modules/finance/periods/checklist";
import { createFxConversion } from "~/modules/fx/conversions.server";
import { saveOrderChargeback } from "~/modules/order-finance/actions.server";
import { syncOrderFinanceAt } from "~/modules/order-finance/sync.server";
import { eachDay, monthEnd } from "~/lib/periods";
import * as G from "../reference/golden";
import type { RefOrderFacts, RefRate } from "../reference/model";
import { OWNER } from "../../helpers";
import { GoldenOrder, money, openGoldenEnv, prodCtx, type GoldenEnv } from "../golden/helpers";

const PG = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!PG)("PostgreSQL: month close vs late postings, parallel closes, snapshot versions (§20.3)", () => {
  let env: GoldenEnv;
  const monthOrders = new Map<string, GoldenOrder[]>();

  beforeAll(async () => {
    const rates: RefRate[] = [...eachDay({ from: "2026-07-01", to: "2026-12-31" })].map((d) => ({ currency: "EUR", date: d, rate: "48.5000", source: "nbu" as const }));
    env = await openGoldenEnv(rates);
    await saveFinanceSettings(prodCtx(env, "2026-07-01T08:00:00Z"), { displayCurrencies: ["UAH", "EUR"] }, { reason: "pg" });
    // По два остаточних замовлення (як G1 без повернення, рахунок імпортовано в тому самому місяці) на серпень, вересень і жовтень.
    for (const month of ["2026-08", "2026-09", "2026-10"]) {
      const list: GoldenOrder[] = [];
      for (const k of [0, 1]) {
        const day = `${month}-${k === 0 ? "05" : "12"}`;
        const shift = (iso: string) => `${day}${iso.slice(10)}`;
        const ref: RefOrderFacts = {
          ...G.G1_ORDER_NO_RETURN,
          id: `pgclose-${month}-${k}`,
          placedAt: shift(G.G1_ORDER_NO_RETURN.placedAt),
          handedOverAt: shift(G.G1_ORDER_NO_RETURN.handedOverAt!),
          sales: G.G1_ORDER_NO_RETURN.sales.map((s) => ({ ...s, happenedAt: shift(s.happenedAt) })),
          transactions: G.G1_ORDER_NO_RETURN.transactions.map((t) => ({ ...t, processedAt: shift(t.processedAt) })),
          valuations: G.G1_ORDER_NO_RETURN.valuations.map((v) => ({ ...v, occurredAt: shift(v.occurredAt) })),
          invoiceLines: G.G1_ORDER_NO_RETURN.invoiceLines.map((l) => ({ ...l, serviceDate: day, importedAt: `${month}-20T09:00:00Z` })),
          partner: undefined,
        };
        const o = await new GoldenOrder(env, ref).create();
        for (const t of [`${day}T13:00:00Z`, `${month}-21T09:00:00Z`]) await o.advance(t);
        expect((await o.finance()).profitState).toBe("final");
        list.push(o);
      }
      monthOrders.set(month, list);
    }
  }, 300_000);

  afterAll(async () => {
    await env?.close();
  });

  async function confirmAll(month: string, at: string) {
    const values: Record<string, string> = {};
    for (const item of CONFIRM_ITEMS) if (item !== "packaging_total_accounted") values[item] = (await confirmItemEntries(env.db, `${month}-01`, item)) > 0 ? "entered" : "none_this_month";
    await confirmMonthItems(prodCtx(env, at), { month: `${month}-01`, values, reason: "pg" });
  }

  const monthIds = async (month: string) =>
    (await env.db.select({ id: financeEntries.id, d: financeEntries.recognizedOn }).from(financeEntries))
      .filter((e) => e.d >= `${month}-01` && e.d <= monthEnd(`${month}-01`))
      .map((e) => e.id)
      .sort();

  for (const month of ["2026-08", "2026-09"]) {
    it(`${month}: close ‖ expense ‖ currency exchange ‖ manual chargeback ‖ late carrier charge of a month order — each before the close (in the snapshot), refused, or late; never silently in the closed month`, async () => {
      const at = `${month === "2026-08" ? "2026-09" : "2026-10"}-03T10:00:00Z`;
      await confirmAll(month, at);
      const [o1, o2] = monthOrders.get(month)!;
      // Додатковий рядок рахунку (послуга датою місяця) — як щойно імпортований WP5, проводить синхронізація WP4.
      const [doc] = await env.db
        .insert(carrierInvoices)
        .values({ carrierCode: "test", documentKind: "invoice", posting: true, invoiceNumber: `PGC-${month}`, invoiceNumberNorm: `PGC-${month}`, fileSha256: randomUUID().replace(/-/g, "").padEnd(64, "0").slice(0, 64), fileSize: 1, fileKind: "csv", operationId: randomUUID(), importedBy: "test-owner", importedAt: new Date(at) })
        .returning({ id: carrierInvoices.id });
      await env.db.insert(carrierInvoiceLines).values({ invoiceId: doc!.id, rowNumber: 1, waybillRaw: "x", waybillNorm: "X", lineKind: "charge", chargeType: "additional_service", chargeDate: `${month}-06`, amount: "35.00", currency: "UAH", shipmentId: [...o1!.shipmentIds.values()][0]!, orderId: o1!.orderId, matchStatus: "matched" });
      const ctx = prodCtx(env, at);
      const ops = await Promise.allSettled([
        closeMonth(ctx, { month: `${month}-01` }),
        createExpense(ctx, { operationId: randomUUID(), category: "services", amount: "777.00", currency: "UAH", dateMode: "single", expenseDate: `${month}-25`, description: "Пізня витрата (вигадано)" }),
        createFxConversion(ctx, { operationId: randomUUID(), occurredOn: `${month}-26`, soldAmount: "100.00", soldCurrency: "EUR", boughtAmount: "4800.00", boughtCurrency: "UAH" }),
        saveOrderChargeback(ctx, { orderId: o2!.orderId, operationId: randomUUID(), amount: "129.00", recovered: "0.00", currency: "EUR", fee: "15.00", feeCurrency: "EUR", outcome: "lost", decidedOn: `${month}-27`, vatReducible: false, fullPartnerCancellation: false }),
        env.db.transaction((tx) => syncOrderFinanceAt(tx, SYSTEM_ACTOR, o1!.orderId, { now: new Date(at) })),
      ]);
      expect(ops[0]!.status, `${month} close: ${String((ops[0] as PromiseRejectedResult).reason ?? "")}`).toBe("fulfilled");
      for (const [i, r] of ops.entries()) {
        if (r.status === "rejected") expect((r.reason as { code?: string }).code, `${month} op ${i}: ${String(r.reason)}`).toBe("finance.error.monthClosed");
      }
      // Нічого не пізніше: знімок = живий перерахунок місяця (курси ті самі) в кожній валюті показу.
      const after = await monthIds(month);
      for (const cur of ["UAH", "EUR"]) {
        const snap = await loadPnlRange(prodCtx(env, at), { from: `${month}-01`, to: monthEnd(`${month}-01`), currency: cur });
        expect(snap.months[0]?.source, `${month} ${cur}`).toBe("snapshot");
        const live = summarizePart(await loadLivePnlTotal(prodCtx(env, at), { from: `${month}-01`, to: monthEnd(`${month}-01`), currency: cur }));
        const s = summarizePart(snap.total);
        expect([money(s.factValue), money(s.turnover), s.coverage.orders], `${month} ${cur}: snapshot = live`).toEqual([money(live.factValue), money(live.turnover), live.coverage.orders]);
      }
      // Записи, проведені тепер (після закриття) — пізні, датою проведення в наступному місяці.
      await env.db.transaction((tx) => syncOrderFinanceAt(tx, SYSTEM_ACTOR, o1!.orderId, { now: new Date(at) }));
      expect(await monthIds(month), `${month}: the closed month's entries do not change`).toEqual(after);
      const extra = await env.db.select().from(financeEntries).where(and(eq(financeEntries.orderId, o1!.orderId), eq(financeEntries.amount, "-35.00")));
      expect(extra).toHaveLength(1);
      if (extra[0]!.recognizedOn > monthEnd(`${month}-01`)) expect(extra[0]).toMatchObject({ isLate: true, originalOn: `${month}-06`, fxOn: `${month}-06` });
    });
  }

  it("two parallel closes of the same month → exactly one closes; one final snapshot per display currency", async () => {
    const at = "2026-11-03T10:00:00Z";
    await confirmAll("2026-10", at);
    const r = await Promise.allSettled([closeMonth(prodCtx(env, at), { month: "2026-10-01" }), closeMonth(prodCtx(env, at), { month: "2026-10-01" }), closeMonth(prodCtx(env, at), { month: "2026-10-01" })]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    for (const x of r) if (x.status === "rejected") expect((x.reason as { code?: string }).code).toBe("financeExpenses.error.alreadyClosed");
    const snaps = await env.db.select().from(financeReportSnapshots).where(and(eq(financeReportSnapshots.periodFrom, "2026-10-01"), eq(financeReportSnapshots.source, "close")));
    expect(snaps.map((s) => [s.reportingCurrency.trim(), s.version]).sort()).toEqual([
      ["EUR", 1],
      ["UAH", 1],
    ]);
  });

  it("snapshot race: 6 parallel saves of the same report → versions 1…6, no duplicates", async () => {
    const ctx = prodCtx(env, "2026-12-01T10:00:00Z");
    const built = await buildReportData(ctx, { kind: "month", period: { from: "2026-11-01", to: "2026-11-30" }, reportingCurrency: "UAH" });
    const r = await Promise.all(
      Array.from({ length: 6 }, () =>
        env.db.transaction((tx) => saveReportSnapshot(tx, OWNER, { kind: "month", periodFrom: "2026-11-01", periodTo: "2026-11-30", reportingCurrency: "UAH", source: "manual", isFinal: false, schemaVersion: built.data.schemaVersion, data: built.data, ratesUsed: built.ratesUsed })),
      ),
    );
    expect(r.map((x) => x.version).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    const rows = await env.db.select().from(financeReportSnapshots).where(and(eq(financeReportSnapshots.periodFrom, "2026-11-01"), eq(financeReportSnapshots.source, "manual")));
    expect(new Set(rows.map((x) => x.version)).size).toBe(6);
  });

  it("a snapshot taken while a long posting transaction is open does not see it; recalculating after the commit changes the data hash («змінено після формування»)", async () => {
    const ctx = prodCtx(env, "2026-12-02T10:00:00Z");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let posted!: () => void;
    const postedP = new Promise<void>((r) => (posted = r));
    const longTx = env.db.transaction(async (tx) => {
      await postEntries(tx, SYSTEM_ACTOR, [{ idempotencyKey: `pg:long:${randomUUID()}`, category: "advertising", recognizedOn: "2026-11-20", fxOn: "2026-11-20", amount: "-1234.56", currency: "UAH", sourceType: "expense", sourceId: randomUUID() }], { now: new Date("2026-12-02T10:00:00Z") });
      posted();
      await held;
    });
    await postedP;
    const built = await buildReportData(ctx, { kind: "month", period: { from: "2026-11-01", to: "2026-11-30" }, reportingCurrency: "UAH" });
    const snap = await env.db.transaction((tx) => saveReportSnapshot(tx, OWNER, { kind: "month", periodFrom: "2026-11-01", periodTo: "2026-11-30", reportingCurrency: "UAH", source: "manual", isFinal: false, schemaVersion: built.data.schemaVersion, data: built.data, ratesUsed: built.ratesUsed }));
    release();
    await longTx;
    const again = await buildReportData(ctx, { kind: "month", period: { from: "2026-11-01", to: "2026-11-30" }, reportingCurrency: "UAH" });
    const { canonicalJson, sha256Hex } = await import("~/modules/finance/core/snapshots.server");
    const recalculated = sha256Hex(canonicalJson(JSON.parse(JSON.stringify(again.data, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)))));
    expect(recalculated).not.toBe(snap.dataSha256);
    // Без нових записів перерахунок дає той самий хеш (виявлення не хибне).
    const same = await buildReportData(ctx, { kind: "month", period: { from: "2026-11-01", to: "2026-11-30" }, reportingCurrency: "UAH" });
    expect(sha256Hex(canonicalJson(JSON.parse(JSON.stringify(same.data, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)))))).toBe(recalculated);
  });
});
