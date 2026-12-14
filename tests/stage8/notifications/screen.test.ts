/**
 * Етап 8 (S8-3A): розділ бота «🔔 Сповіщення» (простір n; docs/stage8-design.md §7, §10) — через справжнє ядро
 * (processInbound) і прив'язки симулятора, PGlite (і PostgreSQL з TEST_DATABASE_URL). Перевіряється: перемикачі лише
 * доступних актору типів (власник — 10, працівник — без фінансових і критичних); перемикання з версією прив'язки (CAS) і
 * редагуванням того самого повідомлення; підроблені кнопки працівника нічого не змінюють; паралельна зміна → «щойно
 * змінилися»; час звіту — готові варіанти, «інший час» (введення ГГ:ХХ: недійсне — підказка, стан лишається), день звіту.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { messengerLinks } from "~/db/schema";
import { NOTIFICATION_TYPES } from "~/modules/messenger/constants";
import { makeT } from "~/i18n";
import type { CoreDeps } from "~/modules/messenger/core.server";
import { processInbound } from "~/modules/messenger/core.server";
import { toLinkView } from "~/modules/messenger/links.server";
import { NOTIFY_SCREEN } from "~/modules/messenger/notifications/screen.server";
import { isQuietHours, kyivMoment } from "~/modules/messenger/notifications/time";
import { QUIET_HOURS } from "~/modules/messenger/notifications/types";
import { SIMULATOR_CAPS } from "~/modules/messenger/simulator/transport.server";
import type { BotRequest, OutAction, OutButton } from "~/modules/messenger/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, RecordingTransport, clock, envelope, ev, joined, linkChat, linkRow, makeDeps } from "../core/helpers";

const OWNER_CHAT = "sim-sc-owner-1";
const STAFF_CHAT = "sim-sc-staff-1";

function buttonsOf(actions: readonly OutAction[]): OutButton[] {
  return actions.flatMap((a) => ((a.kind === "message" || a.kind === "edit") && a.buttons ? a.buttons.flat() : []));
}
const answerOf = (actions: readonly OutAction[]) => actions.find((a): a is Extract<OutAction, { kind: "answer" }> => a.kind === "answer")?.text ?? "";

describe("bot screen «🔔 Сповіщення» (n)", () => {
  let env: TestEnv;
  let deps: CoreDeps;
  const time = clock();
  let ownerLink = "";
  let staffLink = "";

  beforeAll(async () => {
    env = await createTestEnv();
    deps = makeDeps(env, { mode: "demo", transport: new RecordingTransport(), now: time.now });
    ownerLink = await linkChat(deps, DEMO_OWNER, OWNER_CHAT);
    staffLink = await linkChat(deps, DEMO_STAFF, STAFF_CHAT);
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(() => time.advance(61_000));

  const owner = (e: Parameters<typeof envelope>[1]) => processInbound(deps, envelope(OWNER_CHAT, e));
  const staff = (e: Parameters<typeof envelope>[1]) => processInbound(deps, envelope(STAFF_CHAT, e));

  it("owner: a toggle per type (all ✅ by default except picking cards) and the report-time button; staff: 8 toggles, no finance / critical types, no report", async () => {
    const o = await owner(ev.command("notifications"));
    expect(o.outcome).toBe("ok");
    const ob = buttonsOf(o.actions);
    const oToggles = ob.filter((b) => b.callback?.startsWith("n:t:"));
    expect(oToggles).toHaveLength(NOTIFICATION_TYPES.length);
    // Картки комплектації — працівникам складу; затримки — працівникам (власнику — зведення проблем, problem_alert);
    // власнику обидва типово вимкнено (може ввімкнути).
    expect(oToggles.filter((b) => !b.text.startsWith("✅ ")).map((b) => b.callback).sort()).toEqual(["n:t:delivery_delay", "n:t:picking_card"]);
    expect(ob.some((b) => b.callback === "n:time")).toBe(true);
    expect(joined(o.actions)).toContain("Щоденний фінансовий звіт");
    expect(joined(o.actions)).toContain("21:00, за сьогодні");

    const s = await staff(ev.text("🔔 Сповіщення"));
    const sToggles = buttonsOf(s.actions).filter((b) => b.callback?.startsWith("n:t:"));
    expect(sToggles.map((b) => b.callback)).toEqual(
      ["new_order", "address_problem", "waybill_error", "delivery_delay", "parcel_returned", "low_stock", "production_ready", "picking_card"].map((t) => `n:t:${t}`),
    );
    expect(buttonsOf(s.actions).some((b) => b.callback === "n:time")).toBe(false);
    expect(joined(s.actions)).not.toContain("фінансовий звіт");
  });

  it("a toggle flips the type with the link version (CAS), edits the same message and answers with the type name", async () => {
    const before = await linkRow(env, ownerLink);
    const off = await owner(ev.callback("n:t:new_order", 41));
    expect(answerOf(off.actions)).toBe("Вимкнено: Нові замовлення");
    const edit = off.actions.find((a) => a.kind === "edit");
    expect(edit && edit.kind === "edit" ? edit.messageId : null).toBe(41);
    expect(buttonsOf(off.actions).find((b) => b.callback === "n:t:new_order")!.text).toBe("⬜ Нові замовлення");
    const mid = await linkRow(env, ownerLink);
    expect(mid.notificationPrefs).toMatchObject({ new_order: false });
    expect(mid.version).toBe(before.version + 1);
    const on = await owner(ev.callback("n:t:new_order", 41));
    expect(answerOf(on.actions)).toBe("Увімкнено: Нові замовлення");
    expect((await linkRow(env, ownerLink)).notificationPrefs).toMatchObject({ new_order: true });
  });

  it("forged buttons: staff cannot switch on owner-only types or change the report time / day — nothing changes", async () => {
    const before = await linkRow(env, staffLink);
    for (const data of ["n:t:refund", "n:t:daily_finance_report", "n:t:system_error", "n:time", "n:time:0800", "n:day:yesterday"]) {
      const r = await staff(ev.callback(data, 7));
      expect(answerOf(r.actions), data).toBe("Доступно лише власнику.");
    }
    expect((await staff(ev.callback("n:t:bogus_type", 7))).outcome).toBe("invalid");
    const after = await linkRow(env, staffLink);
    expect(after.version).toBe(before.version);
    expect(after.notificationPrefs).toEqual(before.notificationPrefs);
    expect([after.dailyReportTime, after.dailyReportDay]).toEqual([before.dailyReportTime, before.dailyReportDay]);
  });

  it("a concurrent change (stale link version) → «settings just changed», the screen shows the current state, nothing is overwritten", async () => {
    const row = await linkRow(env, ownerLink);
    const stale = { ...toLinkView(row, new Date()), version: row.version - 1 };
    const req: BotRequest = {
      ctx: { ...deps.ctx, actor: DEMO_OWNER },
      actor: DEMO_OWNER,
      link: stale,
      locale: "uk",
      t: makeT("uk"),
      caps: SIMULATOR_CAPS,
      policy: { enabled: true, personalData: "on_request", allowStaff: true },
      event: { kind: "callback", data: "n:t:low_stock", callbackId: "cb-x", messageId: 9 },
      messageId: 9,
    };
    const reply = await NOTIFY_SCREEN.verbs.t!(req, ["low_stock"]);
    expect(reply.journal).toMatchObject({ action: "n.t", outcome: "refused" });
    expect(answerOf(reply.actions)).toContain("щойно змінилися");
    const after = await linkRow(env, ownerLink);
    expect(after.version).toBe(row.version);
    expect(after.notificationPrefs).toEqual(row.notificationPrefs);
    expect(req.link.version).toBe(row.version);
  });

  it("report time: presets, «other time» (HH:MM input: invalid → hint, state kept; valid → saved), day today / yesterday", async () => {
    const screen = await owner(ev.callback("n:time", 12));
    const times = buttonsOf(screen.actions).map((b) => b.callback);
    expect(times).toEqual(expect.arrayContaining(["n:time:0800", "n:time:1200", "n:time:1800", "n:time:2000", "n:time:2100", "n:time:2200", "n:time:ask", "n:day:today", "n:day:yesterday", "n:m"]));
    expect(buttonsOf(screen.actions).find((b) => b.callback === "n:time:2100")!.text).toBe("✅ 21:00");

    const preset = await owner(ev.callback("n:time:0800", 12));
    expect(answerOf(preset.actions)).toBe("Час звіту: 08:00.");
    expect((await linkRow(env, ownerLink)).dailyReportTime).toBe("08:00");

    const ask = await owner(ev.callback("n:time:ask", 12));
    const prompt = ask.actions.find((a) => a.kind === "message");
    expect(prompt && prompt.kind === "message" ? prompt.forceReply : null).toEqual({ placeholder: "ГГ:ХХ" });
    expect((await linkRow(env, ownerLink)).state).toMatchObject({ ns: "n", step: "time" });

    for (const bad of ["25:61", "7", "сьогодні"]) {
      const r = await owner(ev.text(bad));
      expect(joined(r.actions), bad).toContain("Не вдалося розпізнати час");
      expect((await linkRow(env, ownerLink)).state).toMatchObject({ ns: "n", step: "time" });
    }
    const ok = await owner(ev.text("7:30"));
    expect(joined(ok.actions)).toContain("Час звіту: 07:30.");
    const saved = await linkRow(env, ownerLink);
    expect(saved.dailyReportTime).toBe("07:30");
    expect(saved.state).toBeNull();

    const day = await owner(ev.callback("n:day:yesterday", 12));
    expect(answerOf(day.actions)).toBe("Звіт — за вчора.");
    expect((await linkRow(env, ownerLink)).dailyReportDay).toBe("yesterday");
    expect((await owner(ev.callback("n:day:tomorrow", 12))).outcome).toBe("invalid");
    expect((await owner(ev.callback("n:time:2561", 12))).outcome).toBe("invalid");
    expect((await linkRow(env, ownerLink)).dailyReportTime).toBe("07:30");

    // «/cancel» скасовує введення часу.
    await owner(ev.callback("n:time:ask", 12));
    expect(joined((await owner(ev.command("cancel"))).actions)).toContain("Скасовано");
    expect((await linkRow(env, ownerLink)).state).toBeNull();
    await env.handle.db.update(messengerLinks).set({ dailyReportTime: "21:00", dailyReportDay: "today" }).where(eq(messengerLinks.id, ownerLink));
  });

  it("quiet hours are explained accurately on the screen: 22:00–08:00 Kyiv time, all automatic notifications, replies unaffected (review E21)", async () => {
    // Значення — ті самі, що правило відправника (QUIET_HOURS, isQuietHours).
    expect(QUIET_HOURS).toEqual({ from: 22, to: 8 });
    expect(isQuietHours(kyivMoment("2026-12-02", "22:00"))).toBe(true);
    expect(isQuietHours(kyivMoment("2026-12-03", "08:00"))).toBe(false);
    for (const send of [owner, staff]) {
      const text = joined((await send(ev.command("notifications"))).actions);
      expect(text).toContain("Тихі години — з 22:00 до 08:00 за київським часом");
      expect(text).toContain("усі автоматичні сповіщення бота (кожен тип нижче, а також підсумки масових операцій) надходять без звуку");
      expect(text).toContain("Відповіді на ваші команди й кнопки — як завжди");
    }
    const report = joined((await owner(ev.callback("n:time", 15))).actions);
    expect(report).toContain("з 22:00 до 08:00 (тихі години) — без звуку");
  });

  it("English: the screen and the toggle answer follow the link language", async () => {
    await env.handle.db.update(messengerLinks).set({ locale: "en" }).where(eq(messengerLinks.id, staffLink));
    const r = await staff(ev.command("notifications"));
    expect(joined(r.actions)).toContain("Notifications");
    expect(joined(r.actions)).toContain("Quiet hours — 22:00 to 08:00 Kyiv time");
    expect(buttonsOf(r.actions).map((b) => b.text)).toContain("✅ Production batches ready");
    const t = await staff(ev.callback("n:t:low_stock", 3));
    expect(answerOf(t.actions)).toBe("Off: Low stock");
    await staff(ev.callback("n:t:low_stock", 3));
    await env.handle.db.update(messengerLinks).set({ locale: "uk" }).where(eq(messengerLinks.id, staffLink));
  });
});
