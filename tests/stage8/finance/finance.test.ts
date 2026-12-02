/**
 * Етап 8 (S8-2B): розділ «💰 Фінанси» бота — ЛИШЕ власник (docs/stage8-design.md §8.5), справжнє ядро й симулятор демо
 * на ФІНАНСОВОМУ демо етапу 6 (OT_DEMO_FINANCE_SEED; PGlite, PostgreSQL — з TEST_DATABASE_URL):
 *  - працівник: розділу немає, команди й підроблені кнопки → «лише власнику» з журналом forbidden; відмова сервісу
 *    (ForbiddenError) перехоплюється самим екраном;
 *  - числа «Сьогодні / Тиждень / Місяць» = сервіси етапу 6 для тих самих дат (buildLiveReport + formatFinanceReportText —
 *    той самий текст, що сторінка звітів показує як «текст для бота»; оборот, повернення, чиста виручка, прибуток і
 *    прогноз = finance_summary сторінок P&L);
 *  - відсутні гроші — «—», ніколи не 0;
 *  - прибуток замовлення, топ товарів, доставка, собівартість виробництва, звіти-знімки, експорт файлом через симулятор.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, commandJournal, messengerConfirmations } from "~/db/schema";
import { makeT } from "~/i18n";
import { businessDate } from "~/lib/periods";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { formatFinanceCommandOutcome, moneyOrDash, runFinanceCommand, type FinanceSummaryResult } from "~/modules/finance-reports/commands.server";
import { formatFinanceReportText } from "~/modules/finance-reports/report-text";
import { buildLiveReport, getReportSnapshot, listReportSnapshots } from "~/modules/finance-reports/snapshots.server";
import { botReportPeriod } from "~/modules/messenger/finance/periods";
import { getActiveLinkByAddress, toLinkView } from "~/modules/messenger/links.server";
import { FINANCE_SCREEN } from "~/modules/messenger/screens/finance.server";
import { listSimMessages } from "~/modules/messenger/simulator/chat.server";
import { SIMULATOR_CAPS, SimulatorTransport } from "~/modules/messenger/simulator/transport.server";
import type { BotRequest } from "~/modules/messenger/types";
import { loadProductionStats } from "~/modules/production/stats.server";
import type { TestEnv } from "../../helpers";
import { createFinanceDemoEnv, disableFinanceDemoSeed } from "../../stage6/demo/helpers";
import { lastJournal } from "../core/helpers";
import { DEMO_OWNER, DEMO_STAFF, buttons, createBotHarness, ev, joined, keyboard, plain, press, type BotHarness } from "../warehouse/helpers";

let env: TestEnv;
let bot: BotHarness;

beforeAll(async () => {
  env = await createFinanceDemoEnv();
  disableFinanceDemoSeed();
  bot = await createBotHarness(env, { transport: new SimulatorTransport(env.handle.db), chatPrefix: "sim-fin-" });
}, 600_000);
afterAll(async () => {
  disableFinanceDemoSeed();
  await env?.close();
});

const ownerCtx = () => ({ ...bot.deps.ctx, actor: DEMO_OWNER, now: bot.time.now });

describe("finance is owner-only", () => {
  it("staff: no «💰 Фінанси» in the menu; /finance, a text command and forged buttons → «лише власнику», journaled forbidden", async () => {
    expect(keyboard((await bot.send(bot.staffChat, ev.command("menu"))).actions)).not.toContain("💰 Фінанси");
    for (const [event, action] of [
      [ev.command("finance"), "f.m"],
      [ev.callback("f:sum:today", 5), "f.sum"],
      [ev.text("Скільки ми заробили сьогодні?"), "f.sum"],
      [ev.callback("f:o:1001", 5), "f.o"],
      [ev.callback("f:exp:pnl:csv:month", 5), "f.exp"],
      [ev.callback("f:prod:90", 5), "f.prod"],
    ] as const) {
      const r = await bot.send(bot.staffChat, event);
      expect(r.outcome, action).toBe("forbidden");
      expect(joined(r.actions), action).toContain("лише власнику");
      expect(await lastJournal(env), action).toMatchObject({ action, outcome: "forbidden", actorRole: "staff" });
    }
    const exports = await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.actorId, DEMO_STAFF.id));
    expect(exports).toEqual([]);
  });

  it("the screen itself catches ForbiddenError of the finance services (defence in depth, without the core's check)", async () => {
    const link = await getActiveLinkByAddress(env.handle.db, "telegram", bot.staffChat);
    const req: BotRequest = {
      ctx: { ...bot.deps.ctx, actor: DEMO_STAFF },
      actor: DEMO_STAFF,
      link: toLinkView(link!, new Date()),
      locale: "uk",
      t: makeT("uk"),
      caps: SIMULATOR_CAPS,
      policy: { enabled: true, personalData: "on_request", allowStaff: true },
      event: { kind: "callback", data: "f:sum:today", callbackId: "x", messageId: null },
      messageId: null,
    };
    for (const verb of ["m", "sum", "o", "top", "ship", "prod", "rep", "exp"]) {
      const r = await FINANCE_SCREEN.verbs[verb]!(req, verb === "o" ? ["1001"] : []);
      expect(r.journal.outcome, verb).toBe("forbidden");
      expect(r.actions[0], verb).toMatchObject({ kind: "answer", text: "Доступно лише власнику.", alert: true });
    }
  });
});

describe("summary numbers = stage-6 services for the same dates", () => {
  for (const period of ["today", "week", "month"] as const) {
    it(`f:sum:${period} — report text of buildLiveReport and the P&L figures of finance_summary`, async () => {
      const r = await bot.send(bot.ownerChat, ev.callback(`f:sum:${period}`, 1));
      expect(r.outcome).toBe("ok");
      const html = plain(joined(r.actions));
      const ctx = ownerCtx();
      const { kind, range } = botReportPeriod(period, businessDate(ctx.now()));
      if (period === "today") expect(range).toEqual({ from: businessDate(ctx.now()), to: businessDate(ctx.now()) });
      const { value: settings } = await getFinanceSettings(ctx);
      const live = await buildLiveReport(ctx, { kind, period: range, currency: settings.reportingCurrency });
      const text = formatFinanceReportText({ kind, periodFrom: range.from, periodTo: range.to, reportingCurrency: live.currency, isFinal: false, version: null, data: live.data }, "uk");
      expect(html).toContain(text);
      // Ті самі числа, що сторінки P&L (finance_summary → loadPnlRange): жодних власних обчислень у боті.
      const summary = await runFinanceCommand(ctx, "finance_summary", { period: range }, { via: "command" });
      expect(summary.status).toBe("ok");
      const d = (summary as { data: FinanceSummaryResult }).data;
      const m = live.data.metrics;
      expect([m.turnover, m.refunds, m.netRevenue, m.profitFact, m.profitForecast]).toEqual([d.turnover, d.refunds, d.netRevenue, d.profitFact, d.profitForecast]);
      expect(html).toContain(`Оборот: ${moneyOrDash(d.turnover, d.currency, "uk")}`);
      expect(html).toContain(`≈ Прогноз: ${moneyOrDash(d.profitForecast, d.currency, "uk")}`);
      expect(html).toContain("Валовий прибуток:");
      // Назва прибутку — з даних (поточний період відкритий → не «Чистий прибуток»).
      expect(d.profitLabel).toBe("profit_after_recorded_costs");
      expect(html).not.toContain("Чистий прибуток:");
    });
  }

  it("missing money is «—», never 0 (average check, margin, shipping average of an empty day)", async () => {
    const r = await bot.send(bot.ownerChat, ev.callback("f:sum:today", 1));
    const html = plain(joined(r.actions));
    const ctx = ownerCtx();
    const { kind, range } = botReportPeriod("today", businessDate(ctx.now()));
    const { value: settings } = await getFinanceSettings(ctx);
    const m = (await buildLiveReport(ctx, { kind, period: range, currency: settings.reportingCurrency })).data.metrics as Record<string, unknown>;
    const nulls = Object.entries({ averageCheckFact: "Середній чек", grossMargin: "рентабельність" }).filter(([k]) => m[k] === null);
    expect(nulls.length).toBeGreaterThan(0);
    for (const [, label] of nulls) {
      expect(html).toMatch(new RegExp(`${label}:? —`));
      expect(html).not.toMatch(new RegExp(`${label}:? 0,00`));
    }
  });
});

describe("order profit, top products, shipping, production costs, reports", () => {
  it("f:ord → number as text → finance_order text; f:o:<number> — the same", async () => {
    const ask = await bot.send(bot.ownerChat, ev.callback("f:ord", 2));
    expect(ask.actions.some((a) => a.kind === "message" && a.forceReply)).toBe(true);
    const byText = await bot.send(bot.ownerChat, ev.text("1001"));
    const expected = formatFinanceCommandOutcome(await runFinanceCommand(ownerCtx(), "finance_order", { orderNumber: "1001" }, { via: "command" }), "uk");
    expect(plain(joined(byText.actions))).toContain(expected);
    expect((await lastJournal(env)).action).toBe("f.o");
    const byButton = await bot.send(bot.ownerChat, ev.callback("f:o:1001", 3));
    expect(plain(joined(byButton.actions))).toContain(expected);
    const missing = await bot.send(bot.ownerChat, ev.callback("f:o:999999", 3));
    expect(missing.outcome).toBe("not_found");
  });

  it("f:top and f:ship show the stage-6 command texts; audit via = telegram", async () => {
    const top = await bot.send(bot.ownerChat, ev.callback("f:top:lastMonth", 4));
    const range = botReportPeriod("lastMonth", businessDate(ownerCtx().now())).range;
    const expected = formatFinanceCommandOutcome(await runFinanceCommand(ownerCtx(), "finance_top", { dimension: "products", period: range }, { via: "command" }), "uk");
    expect(plain(joined(top.actions))).toContain(expected);
    const ship = await bot.send(bot.ownerChat, ev.callback("f:ship:month", 4));
    expect(plain(joined(ship.actions))).toContain("Доставка за");
    const audits = await env.handle.db.select().from(auditLog).where(eq(auditLog.action, "finance.command_executed"));
    expect(audits.some((a) => (a.details as Record<string, unknown>).via === "telegram")).toBe(true);
  });

  it("f:prod — the stage-7 tool (command_journal channel telegram); amounts per currency = loadProductionStats", async () => {
    const r = await bot.send(bot.ownerChat, ev.callback("f:prod:365", 5));
    const html = plain(joined(r.actions));
    expect(html).toContain("за датою надходження з виробництва");
    const stats = await loadProductionStats(env.handle.db, { today: businessDate(ownerCtx().now()), period: "365", actor: DEMO_OWNER });
    expect(stats.costs!.totals.length).toBeGreaterThan(0);
    for (const total of stats.costs!.totals) expect(html).toContain(moneyOrDash(total.amount, total.currency, "uk"));
    expect(html).toContain(`Отримано ${stats.totals.produced}`);
    const [journal] = await env.handle.db
      .select()
      .from(commandJournal)
      .where(and(eq(commandJournal.channel, "telegram"), eq(commandJournal.tool, "ot_finance_breakdown")));
    expect(journal).toMatchObject({ outcome: "ok", actorRole: "owner" });
  });

  it("f:rep lists snapshots; a snapshot shows formatFinanceReportText of the stored snapshot", async () => {
    const { items } = await listReportSnapshots(ownerCtx(), { limit: 6 });
    expect(items.length).toBeGreaterThan(0);
    const list = await bot.send(bot.ownerChat, ev.callback("f:rep", 6));
    const first = buttons(list.actions).find((b) => b.callback === `f:rep:${items[0]!.id}`);
    expect(first).toBeTruthy();
    const shown = await bot.send(bot.ownerChat, ev.callback(first!.callback!, 7));
    const snap = (await getReportSnapshot(ownerCtx(), items[0]!.id))!;
    const text = formatFinanceReportText(
      { kind: snap.kind, periodFrom: snap.periodFrom, periodTo: snap.periodTo, reportingCurrency: snap.reportingCurrency, isFinal: snap.isFinal, version: snap.version, data: snap.data },
      "uk",
    );
    expect(plain(joined(shown.actions))).toContain(text);
    expect(await lastJournal(env)).toMatchObject({ action: "f.rep", targetType: "report", targetId: snap.id });
  });
});

describe("export (deferred heavy read, file via the simulator)", () => {
  it("dataset → format & period → CSV document with protect_content; finance.exported audited", async () => {
    const list = await bot.send(bot.ownerChat, ev.callback("f:exp", 8));
    const formats = await bot.send(bot.ownerChat, ev.callback(press(list.actions, "Прибутки і збитки"), 9));
    const csv = press(formats.actions, "CSV · Місяць");
    expect(csv).toBe("f:exp:pnl:csv:month");
    const r = await bot.send(bot.ownerChat, ev.callback(csv, 10));
    expect(r.outcome).toBe("ok");
    const docs = (await listSimMessages(env.handle.db, bot.ownerChat)).map((m) => m.payload as Record<string, unknown>).filter((p) => p.kind === "document");
    const doc = docs.at(-1)!;
    const range = botReportPeriod("month", businessDate(ownerCtx().now())).range;
    expect(doc).toMatchObject({ name: `finance-pnl-${range.from}-${range.to}.csv`, contentType: "text/csv; charset=utf-8", protect: true, status: "stored" });
    expect(Number(doc.size)).toBeGreaterThan(10);
    const bytes = Buffer.from(String(doc.data), "base64").toString("utf8");
    expect(bytes.charCodeAt(0)).toBe(0xfeff);
    const [row] = await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.action, "finance.export"));
    expect(row).toMatchObject({ status: "done", resultCode: "exported" });
    expect(await env.handle.db.select().from(auditLog).where(eq(auditLog.action, "finance.exported"))).not.toHaveLength(0);
  });

  it("the accounting workbook is XLSX only (stage-6 formats); a forged CSV for it is a stale button", async () => {
    const formats = await bot.send(bot.ownerChat, ev.callback("f:exp:accounting", 11));
    const labels = buttons(formats.actions).map((b) => b.text);
    expect(labels.filter((l) => l.startsWith("XLSX")).length).toBe(4);
    expect(labels.some((l) => l.startsWith("CSV"))).toBe(false);
    const forged = await bot.send(bot.ownerChat, ev.callback("f:exp:accounting:csv:month", 12));
    expect(forged.outcome).toBe("invalid");
  });
});

describe("finance text commands (owner)", () => {
  it("«Скільки ми заробили сьогодні?», «оборот за тиждень», «прибуток замовлення 1001»", async () => {
    for (const [text, action, fragment] of [
      ["Скільки ми заробили сьогодні?", "f.sum", "💰 Сьогодні"],
      ["оборот за тиждень", "f.sum", "💰 Тиждень"],
      ["прибуток замовлення 1001", "f.o", "Замовлення #1001"],
    ] as const) {
      const r = await bot.send(bot.ownerChat, ev.text(text));
      expect(r.outcome, text).toBe("ok");
      expect(plain(joined(r.actions)), text).toContain(fragment);
      expect((await lastJournal(env)).action, text).toBe(action);
    }
  });
});
