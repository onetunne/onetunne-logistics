/**
 * Етап 8 (S8-3A): щоденний фінансовий звіт (лише власник; docs/stage8-design.md §8.5, §10) — PGlite (і PostgreSQL з
 * TEST_DATABASE_URL), демо з ВИГАДАНИМИ фінансовими даними етапу 6 (createFinanceDemoEnv), прив'язки симулятора.
 * Перевіряється: час не настав → нічого; настав → рівно один звіт (власнику, не працівнику); повторний прохід того самого
 * дня → нічого; день «за вчора»; позначка «із запізненням» (> 3 год після часу звіту — Render «засинає»); числа — ті
 * самі, що buildLiveReport + formatFinanceReportText за той самий день (сервіси власника, uk / en); вимкнений тип і нова
 * прив'язка після часу звіту → нічого.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { messengerLinks } from "~/db/schema";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { formatFinanceReportText } from "~/modules/finance-reports/report-text";
import { buildLiveReport } from "~/modules/finance-reports/snapshots.server";
import { dueDailySlot } from "~/modules/messenger/notifications/daily-report.server";
import { updateNotificationPrefs } from "~/modules/messenger/notifications/prefs.server";
import { addDaysIso, kyivClock, kyivMoment } from "~/modules/messenger/notifications/time";
import { esc } from "~/modules/messenger/render";
import type { ServiceContext } from "~/server/types";
import type { TestEnv } from "../../helpers";
import { createFinanceDemoEnv, disableFinanceDemoSeed } from "../../stage6/demo/helpers";
import { DEMO_OWNER, DEMO_STAFF, linkChat, makeDeps } from "../core/helpers";
import { MIN_MS, RecordingTransport, outbox, pass, plus, resetNotify, send, sentHtml } from "./helpers";

const OWNER_CHAT = "sim-d-owner-1";
const STAFF_CHAT = "sim-d-staff-1";
const at = (date: string, time: string) => kyivMoment(date, time);

describe("daily finance report", () => {
  let env: TestEnv;
  let ownerLink = "";
  let staffLink = "";
  /** День із вигаданими фінансовими даними (оборот > 0). */
  let D = "";
  let currency = "";

  const ownerCtx = (now: Date): ServiceContext => ({ ...env.ctx(DEMO_OWNER), now: () => now });
  const daily = (now: Date) => pass(env, "demo", now, { sources: [], dailyReports: true });
  const version = async () => (await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, ownerLink)))[0]!.version;
  const setPrefs = async (patch: Parameters<typeof updateNotificationPrefs>[2]) =>
    updateNotificationPrefs({ ...env.ctx(DEMO_OWNER) }, ownerLink, patch, { expectedVersion: await version() });

  beforeAll(async () => {
    env = await createFinanceDemoEnv();
    const deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport() });
    ownerLink = await linkChat(deps, DEMO_OWNER, OWNER_CHAT);
    staffLink = await linkChat(deps, DEMO_STAFF, STAFF_CHAT);
    currency = (await getFinanceSettings(env.ctx(DEMO_OWNER))).value.reportingCurrency;
    // Найновіший день із оборотом у вигаданих фінансових даних (звіт — не порожній).
    const today = kyivClock(new Date()).date;
    for (let i = 1; i <= 60 && !D; i++) {
      const day = addDaysIso(today, -i);
      const r = await buildLiveReport(ownerCtx(at(addDaysIso(day, 1), "12:00")), { kind: "day", period: { from: day, to: day }, currency });
      const turnover = (r.data.metrics as { turnover?: unknown }).turnover;
      if (typeof turnover === "string" && Number(turnover) > 0) D = day;
    }
    expect(D, "a demo day with turnover").not.toBe("");
  }, 300_000);
  afterAll(async () => {
    disableFinanceDemoSeed();
    await env?.close();
  });
  beforeEach(async () => {
    await resetNotify(env);
    await env.handle.db.update(messengerLinks).set({ lastDailyReportOn: null, linkedAt: at(addDaysIso(D, -1), "10:00"), locale: "uk" }).where(eq(messengerLinks.id, ownerLink));
    // Щоденний КОРОТКИЙ звіт (daily_ops_report) того самого часу перевіряє tests/ops/monitoring — тут лише фінансовий.
    await setPrefs({ enabled: { daily_finance_report: true, daily_ops_report: false }, dailyReportTime: "21:00", dailyReportDay: "today" });
  });

  it("time not reached → nothing; reached → exactly one report for the owner (never staff); the same day again → nothing", async () => {
    expect((await daily(at(D, "20:59"))).total).toBe(0);
    // Сталий стан (учорашній звіт уже надіслано) — так само нічого до 21:00.
    await env.handle.db.update(messengerLinks).set({ lastDailyReportOn: addDaysIso(D, -1) }).where(eq(messengerLinks.id, ownerLink));
    expect((await daily(at(D, "20:59"))).total).toBe(0);
    const r = await daily(at(D, "21:00"));
    expect(r.total).toBe(1);
    const rows = await outbox(env, { kind: "daily_finance_report" });
    expect(rows.map((x) => [x.linkId, x.dedupeKey])).toEqual([[ownerLink, `daily:${ownerLink}:${D}`]]);
    expect(rows[0]!.payload).toMatchObject({ date: D, day: "today", time: "21:00", currency, slotAt: at(D, "21:00").toISOString() });
    expect((await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, ownerLink)))[0]!.lastDailyReportOn).toBe(D);
    expect(rows.some((x) => x.linkId === staffLink)).toBe(false);
    for (const now of [at(D, "21:02"), at(D, "23:59"), at(addDaysIso(D, 1), "08:00")]) expect((await daily(now)).total, now.toISOString()).toBe(0);
    expect(await outbox(env, { kind: "daily_finance_report" })).toHaveLength(1);
  });

  it("«for yesterday»: at the report time the report covers the previous day", async () => {
    await setPrefs({ dailyReportDay: "yesterday", dailyReportTime: "08:00" });
    const next = addDaysIso(D, 1);
    expect((await daily(at(next, "07:59"))).total).toBe(0);
    expect((await daily(at(next, "08:00"))).total).toBe(1);
    const [row] = await outbox(env, { kind: "daily_finance_report" });
    expect(row!.payload).toMatchObject({ date: D, day: "yesterday", time: "08:00" });
    expect(dueDailySlot(at(next, "08:00"), "08:00", "yesterday", at(D, "10:00"))).toMatchObject({ slotDate: next, reportDate: D });
    // Щойно ввімкнений звіт (ще не надсилався) не надсилає вчорашнього до свого першого часу; сталий — надсилає пропущений.
    expect(dueDailySlot(at(next, "07:00"), "08:00", "today", at(D, "06:00"), null)).toBeNull();
    expect(dueDailySlot(at(next, "07:00"), "08:00", "today", at(D, "06:00"), addDaysIso(D, -1))).toMatchObject({ slotDate: D, reportDate: D });
    expect(dueDailySlot(at(next, "07:00"), "08:00", "today", at(D, "09:00"), addDaysIso(D, -1))).toBeNull();
  });

  it("the text: the numbers of buildLiveReport + formatFinanceReportText for the same day (uk and en); on time — no «late» line", async () => {
    const now = at(D, "21:00");
    await daily(now);
    const transport = new RecordingTransport();
    await send(env, "demo", plus(now, MIN_MS), transport);
    const html = sentHtml(transport, OWNER_CHAT).join("\n");
    const live = await buildLiveReport(ownerCtx(now), { kind: "day", period: { from: D, to: D }, currency });
    const input = { kind: "day" as const, periodFrom: D, periodTo: D, reportingCurrency: live.currency, isFinal: false, version: null, data: live.data };
    expect(html).toContain("Щоденний фінансовий звіт");
    expect(html).toContain(esc(formatFinanceReportText(input, "uk")));
    expect(html).not.toContain("із запізненням");

    await resetNotify(env);
    await env.handle.db.update(messengerLinks).set({ lastDailyReportOn: null, locale: "en" }).where(eq(messengerLinks.id, ownerLink));
    await daily(now);
    const en = new RecordingTransport();
    await send(env, "demo", plus(now, MIN_MS), en);
    const enHtml = sentHtml(en, OWNER_CHAT).join("\n");
    expect(enHtml).toContain("Daily finance report");
    expect(enHtml).toContain(esc(formatFinanceReportText(input, "en")));
  });

  it("sent more than 3 h after the report time (the free Render plan slept) → «sent late»; a missed evening comes after waking up", async () => {
    // Звіти вже надходили (за D−1); сервер «спав» з 20:00 до 01:30 наступного дня: звіт за D (21:00) — після пробудження.
    await env.handle.db.update(messengerLinks).set({ lastDailyReportOn: addDaysIso(D, -1) }).where(eq(messengerLinks.id, ownerLink));
    const wake = at(addDaysIso(D, 1), "01:30");
    expect((await daily(wake)).total).toBe(1);
    const [row] = await outbox(env, { kind: "daily_finance_report" });
    expect(row!.payload).toMatchObject({ date: D, day: "today" });
    const transport = new RecordingTransport();
    await send(env, "demo", wake, transport);
    const html = sentHtml(transport, OWNER_CHAT).join("\n");
    expect(html).toContain("Надіслано із запізненням");
    expect(html).toContain("21:00");
    // Поставлено вчасно, але надіслано через > 3 год (черга стояла) — так само позначка.
    await resetNotify(env);
    await env.handle.db.update(messengerLinks).set({ lastDailyReportOn: null }).where(eq(messengerLinks.id, ownerLink));
    await daily(at(D, "21:00"));
    const late = new RecordingTransport();
    await send(env, "demo", at(addDaysIso(D, 1), "00:30"), late);
    expect(sentHtml(late, OWNER_CHAT).join("\n")).toContain("Надіслано із запізненням");
  });

  it("the type switched off → no report; a link created after the report time gets none for that day", async () => {
    await setPrefs({ enabled: { daily_finance_report: false } });
    expect((await daily(at(D, "21:30"))).total).toBe(0);
    await setPrefs({ enabled: { daily_finance_report: true } });
    await env.handle.db.update(messengerLinks).set({ linkedAt: at(D, "21:10") }).where(eq(messengerLinks.id, ownerLink));
    expect((await daily(at(D, "21:30"))).total).toBe(0);
    expect((await daily(at(addDaysIso(D, 1), "21:00"))).total).toBe(1);
    expect((await outbox(env, { kind: "daily_finance_report" }))[0]!.dedupeKey).toBe(`daily:${ownerLink}:${addDaysIso(D, 1)}`);
  });
});
