/**
 * Етап 6, WP10: підготовка Telegram і ШІ (docs/stage6-design.md §13.3, §13.4) на фінансовому демо (лише підготовка —
 * бота й мовної моделі немає, нічого не надсилається):
 * - FINANCE_COMMAND_NAMES: кожна команда виконується для власника (дані з тих самих сервісів, що сторінки); працівник і
 *   підроблений працівник із фінансовими дозволами — ForbiddenError (дозвіл І роль owner); невідома команда / неправильний
 *   вхід (період > 366 днів, валюта поза валютами показу) — відмова; кожен виклик — журнал без сум;
 * - реєстр не приймає команду-зміну без підтвердження, перегляду й operationId; виконавець для зміни: без confirmed —
 *   перегляд (нічого не змінено), з confirmed — під FIOP-блокуванням operationId;
 * - formatFinanceCommandOutcome і formatFinanceReportText (знімок ЗАКРИТОГО демо-місяця) uk / en: назва прибутку за §2.7
 *   («Чистий прибуток» / «Net profit» лише для закритого місяця), «—» для відсутнього, без персональних даних, імен
 *   партнерів і номерів накладних; англійський текст — без кирилиці;
 * - сповіщення фінансового звіту — audience owner + finance.view: працівник (і підроблений) не отримує;
 * - FinanceAnalystDatasetV1: жоден ключ не збігається з name|email|phone|address|city|zip|postal|note, жоден рядок — з
 *   email / телефоном; fxRatesUsed — справжні рядки fx_rates (id і версія); суми — десяткові рядки, відсутнє — null.
 * Усі дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { demoCalendar, type DemoCalendar } from "~/db/seed/demo-finance.server";
import { DEMO_PARTNERS } from "~/db/seed/demo-finance-data";
import * as schema from "~/db/schema";
import { ForbiddenError, makeActor, type Actor } from "~/domain/permissions";
import { recipientsFor } from "~/integrations/notifications/types";
import { addDays, monthEnd } from "~/lib/periods";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { pnlFigures } from "~/modules/finance-analytics/views";
import { buildFinanceAnalystDataset, FINANCE_ANALYST_FIELDS, financeAnalystDatasetV1Schema } from "~/modules/finance-reports/analyst.server";
import {
  assertFinanceCommandShape,
  FINANCE_COMMAND_NAMES,
  FINANCE_COMMANDS,
  financeCommandsFor,
  formatFinanceCommandOutcome,
  runFinanceCommand,
  type AnyFinanceCommand,
  type FinanceSummaryResult,
} from "~/modules/finance-reports/commands.server";
import { financeReportNotification } from "~/modules/finance-reports/notifications";
import { formatFinanceReportText } from "~/modules/finance-reports/report-text";
import { findReportSnapshot } from "~/modules/finance-reports/snapshots.server";
import { OWNER, STAFF, type TestEnv } from "../../helpers";
import { createFinanceDemoEnv } from "../demo/helpers";

const FORGED: Actor = { ...STAFF, id: "forged-cmd", permissions: new Set([...STAFF.permissions, "finance.view", "finance.manage"]) };
const CYRILLIC = /[А-Яа-яІіЇїЄєҐґ]/;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE = /\+?\d[\d\s().-]{8,}\d/;
const FORBIDDEN_KEY = /(name|email|phone|address|city|zip|postal|note)/i;

let env: TestEnv;
let cal: DemoCalendar;
let secrets: string[];
beforeAll(async () => {
  cal = demoCalendar(new Date());
  env = await createFinanceDemoEnv();
  // Те, що НІКОЛИ не має потрапити в тексти бота й набір для ШІ: імена партнерів, номери накладних, персональні дані.
  const waybills = (await env.handle.db.select({ n: schema.shipments.waybillNumber }).from(schema.shipments)).map((r) => r.n).filter((n): n is string => Boolean(n) && n!.length >= 6);
  const external = (await env.handle.db.select({ n: schema.orderExternalWaybills.numberNorm }).from(schema.orderExternalWaybills)).map((r) => r.n);
  const people = (
    await env.handle.db
      .select({ email: schema.orders.email, phone: schema.orders.contactPhone, last: schema.orders.shipLastName, address: schema.orders.shipAddress1, shipPhone: schema.orders.shipPhone })
      .from(schema.orders)
  )
    .flatMap((r) => [r.email, r.phone, r.last, r.address, r.shipPhone])
    .filter((x): x is string => Boolean(x) && x!.length >= 5);
  secrets = [...DEMO_PARTNERS.map((p) => p.displayName), ...waybills, ...external, ...people];
  expect(waybills.length).toBeGreaterThan(0);
}, 300_000);
afterAll(async () => {
  await env?.close();
});

const inputs: Record<(typeof FINANCE_COMMAND_NAMES)[number], unknown> = {
  finance_summary: { period: "lastMonth", compare: "previous" },
  finance_order: { orderNumber: "" },
  finance_top: { dimension: "products", period: "lastMonth" },
  finance_shipping: { period: "lastMonth" },
  finance_partners: { period: { from: "2026-01-01", to: "2026-12-31" } },
  finance_attention: {},
};
const noSecrets = (text: string) => {
  for (const s of secrets) expect(text.includes(s), `leaks ${s.slice(0, 3)}…`).toBe(false);
  expect(text).not.toMatch(EMAIL);
};

describe("finance commands (Telegram preparation)", () => {
  it("each command runs for the owner; staff and a forged staff actor with finance permissions are refused (403) before anything is read", async () => {
    const [order] = await env.handle.db.select({ n: schema.orders.orderNumber }).from(schema.orderFinance).innerJoin(schema.orders, eq(schema.orders.id, schema.orderFinance.orderId)).where(eq(schema.orderFinance.profitState, "final")).limit(1);
    inputs.finance_order = { orderNumber: order!.n };
    expect([...FINANCE_COMMANDS.keys()].sort()).toEqual([...FINANCE_COMMAND_NAMES].sort());
    for (const name of FINANCE_COMMAND_NAMES) {
      const r = await runFinanceCommand(env.ctx(OWNER), name, inputs[name], { via: "telegram" });
      expect(r, name).toMatchObject({ status: "ok", command: name, risk: "read", data: { kind: name } });
      for (const locale of ["uk", "en"] as const) {
        const text = formatFinanceCommandOutcome(r, locale);
        expect(text.length, name).toBeGreaterThan(10);
        expect(text).not.toMatch(/undefined|null|NaN|\[object/);
        noSecrets(text);
        // Англійський текст — без кирилиці (крім назв товарів магазину в рейтингу товарів: це дані магазину, не переклад).
        if (locale === "en") expect(name === "finance_top" ? text.split("\n")[0]! : text, `${name} en`).not.toMatch(CYRILLIC);
      }
      for (const actor of [STAFF, FORGED]) {
        await expect(runFinanceCommand(env.ctx(actor), name, inputs[name], { via: "telegram" }), `${name} ${actor.id}`).rejects.toBeInstanceOf(ForbiddenError);
      }
    }
    expect(financeCommandsFor(OWNER).map((c) => c.name).sort()).toEqual([...FINANCE_COMMAND_NAMES].sort());
    expect(financeCommandsFor(STAFF)).toEqual([]);
    expect(financeCommandsFor(FORGED)).toEqual([]);
    expect(financeCommandsFor(OWNER, "en").find((c) => c.name === "finance_summary")?.label).toBe("Finance for a period");
  });

  it("finance_summary = the P&L service; the profit name follows §2.7; forecast is a separate number; «—» when there is no value", async () => {
    const r = await runFinanceCommand(env.ctx(OWNER), "finance_summary", { period: { from: cal.m2, to: monthEnd(cal.m2) } });
    const d = (r as { data: FinanceSummaryResult }).data;
    const pnl = await loadPnlRange(env.ctx(OWNER), { from: cal.m2, to: monthEnd(cal.m2), currency: "UAH" });
    const fig = pnlFigures(pnl.total);
    expect([d.turnover, d.netRevenue, d.profitFact, d.profitForecast, d.profitLabel]).toEqual([fig.turnover, fig.netRevenue, fig.profitFact, fig.profitForecast, "net_profit"]);
    expect(d.snapshotMonths).toEqual([cal.m2]);
    expect(formatFinanceCommandOutcome(r, "uk")).toContain("Чистий прибуток: факт");
    expect(formatFinanceCommandOutcome(r, "en")).toContain("Net profit: actual");
    const open = await runFinanceCommand(env.ctx(OWNER), "finance_summary", { period: "thisMonth" });
    const uk = formatFinanceCommandOutcome(open, "uk");
    expect(uk).toContain("Прибуток після врахованих витрат");
    expect(uk).not.toContain("Чистий прибуток");
    // Порожній період: прибуток без жодного остаточного замовлення не стає 0 — «—».
    const empty = await runFinanceCommand(env.ctx(OWNER), "finance_summary", { period: { from: "2025-01-01", to: "2025-01-31" } });
    expect((empty as { data: FinanceSummaryResult }).data.coverage.orders).toBe(0);
    expect(formatFinanceCommandOutcome(empty, "uk")).toMatch(/≈ Прогноз: (—|0,00 грн)/);
  });

  it("refusals: unknown command, invalid input (> 366 days, from after to, bad currency, bad order number) — refused with issues; an unknown order — a domain error text; every call audited without amounts", async () => {
    expect(await runFinanceCommand(env.ctx(OWNER), "finance_delete_everything", {})).toMatchObject({ status: "refused", reason: "unknown_command" });
    for (const input of [{ period: { from: "2025-01-01", to: "2026-06-01" } }, { period: { from: "2026-02-01", to: "2026-01-01" } }, { period: "yesterday", currency: "EURO" }, { period: "nextYear" }]) {
      expect(await runFinanceCommand(env.ctx(OWNER), "finance_summary", input), JSON.stringify(input)).toMatchObject({ status: "refused", reason: "invalid_input" });
    }
    expect(await runFinanceCommand(env.ctx(OWNER), "finance_order", { orderNumber: "bad number!" })).toMatchObject({ status: "refused", reason: "invalid_input" });
    const cur = await runFinanceCommand(env.ctx(OWNER), "finance_summary", { period: "yesterday", currency: "CHF" });
    expect(cur).toMatchObject({ status: "error", code: "financeCommands.error.currency" });
    const missing = await runFinanceCommand(env.ctx(OWNER), "finance_order", { orderNumber: "9999999" });
    expect(missing).toMatchObject({ status: "error", code: "financeCommands.error.orderNotFound", params: { order: "#9999999" } });
    expect(formatFinanceCommandOutcome(missing, "uk")).toBe("Не вдалося виконати: Замовлення #9999999 не знайдено.");
    expect(formatFinanceCommandOutcome({ status: "refused", command: "x", reason: "forbidden" }, "en")).toBe("Financial data is available to the owner only.");
    const audit = await env.handle.db.select().from(schema.auditLog).where(eq(schema.auditLog.entityType, "finance_command"));
    expect(audit.length).toBeGreaterThan(FINANCE_COMMAND_NAMES.length);
    for (const a of audit) {
      expect(JSON.stringify(a.details)).not.toMatch(/\d+\.\d{2}/);
      expect(Object.keys(a.details as object)).toEqual(expect.arrayContaining(["command", "via"]));
    }
  });

  it("the registry refuses a write command without confirmation / preview / operationId; the executor previews without confirmed and runs a confirmed write under the operationId lock", async () => {
    const base = { name: "finance_test_write", permission: "finance.manage" as const, risk: "write" as const, requiresConfirmation: true, hasPreview: true, hasOperationId: true };
    expect(() => assertFinanceCommandShape(base)).not.toThrow();
    for (const bad of [{ requiresConfirmation: false }, { hasPreview: false }, { hasOperationId: false }, { permission: "finance.view" as const }, { name: "drop_tables" }]) {
      expect(() => assertFinanceCommandShape({ ...base, ...bad }), JSON.stringify(bad)).toThrow();
    }
    const runs: string[] = [];
    const write: AnyFinanceCommand = {
      name: "finance_test_write",
      description: "test",
      input: z.object({ operationId: z.string().uuid() }).strict(),
      permission: "finance.manage",
      risk: "write",
      requiresConfirmation: true,
      operationIdOf: (i) => (i as { operationId: string }).operationId,
      preview: async () => ({ kind: "preview" }),
      run: async (_ctx, i) => {
        runs.push((i as { operationId: string }).operationId);
        return { kind: "done" };
      },
    };
    const registry = new Map([[write.name, write]]);
    const op = "11111111-2222-4333-8444-555555555555";
    expect(await runFinanceCommand(env.ctx(OWNER), write.name, { operationId: op }, {}, registry)).toMatchObject({ status: "confirmation_required", preview: { kind: "preview" } });
    expect(runs).toEqual([]);
    expect(await runFinanceCommand(env.ctx(OWNER), write.name, { operationId: op }, { confirmed: true }, registry)).toMatchObject({ status: "ok", data: { kind: "done" } });
    expect(runs).toEqual([op]);
    // Власник без finance.manage (неможливо для справжнього власника — підстраховка) — відмова на рівні команди.
    const viewer = { ...OWNER, permissions: new Set([...OWNER.permissions].filter((p) => p !== "finance.manage")) } as Actor;
    expect(await runFinanceCommand(env.ctx(viewer), write.name, { operationId: op }, { confirmed: true }, registry)).toMatchObject({ status: "refused", reason: "forbidden", permission: "finance.manage" });
  });
});

describe("report text for the bot (formatFinanceReportText) — the CLOSED demo month", () => {
  it("uk and en: «Чистий прибуток» / «Net profit», amounts, coverage; no customer data, no partner names, no waybill numbers; English has no Cyrillic", async () => {
    const snap = await findReportSnapshot(env.ctx(OWNER), { kind: "month", from: cal.m2, currency: "UAH" });
    expect(snap?.isFinal).toBe(true);
    const input = { kind: snap!.kind, periodFrom: snap!.periodFrom, periodTo: snap!.periodTo, reportingCurrency: snap!.reportingCurrency, isFinal: snap!.isFinal, version: snap!.version, data: snap!.data };
    const uk = formatFinanceReportText(input, "uk");
    const en = formatFinanceReportText(input, "en");
    const month = `${cal.m2.slice(5, 7)}.${cal.m2.slice(0, 4)}`;
    expect(uk.split("\n")[0]).toBe(`Фінансовий звіт: місяць ${month} (UAH) · остаточний знімок, версія ${snap!.version}`);
    expect(uk).toContain("Чистий прибуток: факт ");
    expect(uk).not.toContain("Прибуток після врахованих витрат");
    expect(en).toContain("Net profit: actual ");
    expect(en.split("\n")[0]).toMatch(/^Finance report: month \d{2}\/\d{4} \(UAH\) · final snapshot, version \d+$/);
    const profit = snap!.data!.metrics.profitFact as string;
    expect(profit).toMatch(/^-?\d+\.\d{2}$/);
    expect(uk).toContain(profit.replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, " "));
    for (const text of [uk, en]) {
      noSecrets(text);
      expect(text).not.toMatch(/undefined|null|NaN/);
      expect(text).not.toMatch(PHONE);
    }
    expect(en).not.toMatch(CYRILLIC);
    // Знімок відкритого місяця — «Прибуток після врахованих витрат» і підказка про чистий прибуток.
    const openText = formatFinanceReportText({ ...input, kind: "month", periodFrom: cal.m1, periodTo: monthEnd(cal.m1), isFinal: false, version: null, data: { ...snap!.data!, profitLabel: "profit_after_recorded_costs" } }, "uk");
    expect(openText).toContain("Прибуток після врахованих витрат: факт");
    expect(openText).toContain("закрийте місяць");
    // Відсутні значення — «—», ніколи «0».
    const missing = formatFinanceReportText({ ...input, data: { ...snap!.data!, metrics: { ...snap!.data!.metrics, profitFact: null, averageCheckFact: null } } }, "uk");
    expect(missing).toContain("Чистий прибуток: факт — (за");
    expect(missing).toContain("Середній чек: — (за");
    expect(formatFinanceReportText({ ...input, data: null }, "en")).toContain("could not be read");
  });

  it("the finance report notification is for the owner only (audience owner + finance.view): staff and a forged staff actor are not recipients", async () => {
    const snap = await findReportSnapshot(env.ctx(OWNER), { kind: "month", from: cal.m2, currency: "UAH" });
    const n = financeReportNotification({ kind: "month", periodFrom: snap!.periodFrom, periodTo: snap!.periodTo, reportingCurrency: "UAH", isFinal: true, version: snap!.version, data: snap!.data }, "uk", "/app/finance/reports");
    expect([n.category, n.audience, n.requiredPermission, n.severity]).toEqual(["daily_report", "owner", "finance.view", "info"]);
    expect(n.body).toContain("Чистий прибуток");
    const ownerNoFinance = makeActor({ id: "o2", displayName: "O2", role: "owner" });
    expect(recipientsFor(n, [OWNER, STAFF, FORGED, ownerNoFinance]).map((a) => a.id)).toEqual([OWNER.id, ownerNoFinance.id]);
    expect(recipientsFor({ audience: "staff" }, [OWNER, STAFF]).map((a) => a.id)).toEqual([OWNER.id, STAFF.id]);
    expect(recipientsFor({ audience: "staff", requiredPermission: "finance.view" }, [STAFF, FORGED]).map((a) => a.id)).toEqual([FORGED.id]);
  });
});

describe("FinanceAnalystDatasetV1 (AI preparation)", () => {
  it("no key equals or contains name|email|phone|address|city|zip|postal|note; no string looks like an e-mail or phone; fxRatesUsed are real rows; validates against the exported schema", async () => {
    const ds = await buildFinanceAnalystDataset(env.ctx(OWNER), { from: cal.m1, to: addDays(cal.m1, 29), granularity: "week" });
    expect(financeAnalystDatasetV1Schema.safeParse(ds).success).toBe(true);
    expect(Object.keys(ds)).toEqual([...FINANCE_ANALYST_FIELDS]);
    const walk = (v: unknown, path: string) => {
      if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
      else if (v && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) {
          expect(k, `${path}.${k}`).not.toMatch(FORBIDDEN_KEY);
          walk(x, `${path}.${k}`);
        }
      } else if (typeof v === "string") {
        expect(v, path).not.toMatch(EMAIL);
        if (!/^\d{4}-\d{2}-\d{2}/.test(v) && !/^[0-9a-f-]{36}$/.test(v) && !/^-?\d+(\.\d+)?$/.test(v)) expect(v, path).not.toMatch(PHONE);
      }
    };
    walk(ds, "$");
    noSecrets(JSON.stringify(ds));
    expect(ds.fxRatesUsed.length).toBeGreaterThan(0);
    const fx = new Map((await env.handle.db.select().from(schema.fxRates)).map((r) => [r.id, r]));
    for (const r of ds.fxRatesUsed) {
      const row = fx.get(r.rateId)!;
      expect([row.currency.trim(), row.effectiveDate, row.version, row.source]).toEqual([r.currency, r.date, r.version, r.source]);
    }
    expect(ds.partners.every((p) => p.code === null || !DEMO_PARTNERS.some((d) => d.displayName === p.code))).toBe(true);
    expect(ds.topOrders.length).toBeLessThanOrEqual(20);
    expect(ds.pnl.find((p) => p.key === "PR")).toBeTruthy();
    // Суми — десяткові рядки, відсутнє — null зі станом.
    for (const p of ds.pnl) {
      if (p.actual === null) expect(["missing", "forecast"]).toContain(p.state);
      else expect(p.actual).toMatch(/^-?\d+\.\d{2}$/);
    }
  });

  it("staff and a forged staff actor are refused; a period longer than 366 days is refused", async () => {
    for (const actor of [STAFF, FORGED]) await expect(buildFinanceAnalystDataset(env.ctx(actor), { from: cal.m1, to: cal.today })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(buildFinanceAnalystDataset(env.ctx(OWNER), { from: "2025-01-01", to: "2026-06-01" })).rejects.toThrow(RangeError);
    // Ліміт набору — 366 днів незалежно від деталізації (місяць дозволив би довший період у звітах).
    await expect(buildFinanceAnalystDataset(env.ctx(OWNER), { from: "2025-01-01", to: "2026-06-01", granularity: "month" })).rejects.toThrow(RangeError);
  });
});
