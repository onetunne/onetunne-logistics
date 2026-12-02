/**
 * Етап 6, WP11b: позаминулий місяць демо закривається за БУДЬ-ЯКОГО дня заповнення (дати демо відносні до ctx.now() за
 * Києвом): 1-ше число й останній день місяця (зокрема межа доби за Києвом ≠ UTC), 1 січня (зміна року), 1 березня
 * (короткий лютий), за 3 дні до кінця місяця. M2 — завжди повністю минулий місяць; закриття — справжнім WP6 closeMonth
 * (остаточні знімки в кожній валюті показу + один ручний), «Чистий прибуток» — лише для M2.
 */
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import * as schema from "~/db/schema";
import { demoCalendar } from "~/db/seed/demo-finance.server";
import { seedDemoData } from "~/db/seed/seed.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { businessDate, isFullyPastMonth, monthEnd } from "~/lib/periods";
import { loadProfitLabel } from "~/modules/finance/core/profit-label.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { enableFinanceDemoSeed } from "./helpers";

const DISPLAY = ["EUR", "GBP", "PLN", "UAH", "USD"];

const CASES: Array<{ name: string; at: string; today: string; m2: string }> = [
  { name: "1st day of a month (Kyiv morning)", at: "2026-11-01T07:00:00.000Z", today: "2026-11-01", m2: "2026-09-01" },
  { name: "last day of a month (Kyiv 23:30, EET)", at: "2026-10-31T21:30:00.000Z", today: "2026-10-31", m2: "2026-08-01" },
  { name: "1st day in Kyiv while UTC is still the last day", at: "2026-10-31T22:30:00.000Z", today: "2026-11-01", m2: "2026-09-01" },
  { name: "1 January (the year changes)", at: "2026-01-01T06:00:00.000Z", today: "2026-01-01", m2: "2025-11-01" },
  { name: "1 March (after a short February)", at: "2026-03-01T08:00:00.000Z", today: "2026-03-01", m2: "2026-01-01" },
  { name: "3 days before the month end", at: "2026-11-27T09:00:00.000Z", today: "2026-11-27", m2: "2026-09-01" },
];

describe("the month before last is closed whatever the day of the seed", () => {
  enableFinanceDemoSeed();
  for (const c of CASES) {
    it(`${c.name}: ${c.at} → M2 ${c.m2} closed with «Чистий прибуток», final snapshots in every display currency + one manual`, async () => {
      const at = new Date(c.at);
      const cal = demoCalendar(at);
      expect([cal.today, cal.m2]).toEqual([c.today, c.m2]);
      expect(businessDate(at)).toBe(c.today);
      expect(isFullyPastMonth(cal.m2, cal.today)).toBe(true);
      let env: TestEnv | undefined;
      try {
        env = await createTestEnv({ seed: false });
        await seedDemoData({ ...env.ctx(SYSTEM_ACTOR), now: () => at });
        const db = env.handle.db;
        const periods = await db.select().from(schema.financePeriods);
        const m2 = periods.find((p) => p.month === cal.m2);
        expect([m2?.status, m2?.netProfitEligible]).toEqual(["closed", true]);
        // Лише позаминулий місяць закрито; минулий — відкритий.
        expect(periods.filter((p) => p.status === "closed").map((p) => p.month)).toEqual([cal.m2]);
        const snaps = await db
          .select()
          .from(schema.financeReportSnapshots)
          .where(and(eq(schema.financeReportSnapshots.kind, "month"), eq(schema.financeReportSnapshots.periodFrom, cal.m2)));
        expect(snaps.filter((s) => s.isFinal && s.source === "close").map((s) => s.reportingCurrency.trim()).sort()).toEqual(DISPLAY);
        expect(snaps.filter((s) => s.source === "manual").map((s) => [s.reportingCurrency.trim(), s.isFinal])).toEqual([["UAH", false]]);
        expect(snaps.every((s) => s.periodTo === monthEnd(cal.m2))).toBe(true);
        expect(await loadProfitLabel(db, { from: cal.m2, to: monthEnd(cal.m2) })).toBe("net_profit");
        expect(await loadProfitLabel(db, { from: cal.m1, to: monthEnd(cal.m1) })).toBe("profit_after_recorded_costs");
        expect(await loadProfitLabel(db, { from: cal.m2, to: monthEnd(cal.m1) })).toBe("profit_after_recorded_costs");
        // Замовлення «поза застосунком без трек-номера» — у відкритому місяці.
        const [outside] = await db
          .select({ on: schema.orderFinance.recognizedOn })
          .from(schema.orderFinance)
          .innerJoin(schema.orders, eq(schema.orders.id, schema.orderFinance.orderId))
          .where(eq(schema.orders.orderNumber, "#0991"));
        expect(outside!.on! >= cal.m1).toBe(true);
      } finally {
        await env?.close();
      }
    }, 300_000);
  }
});
