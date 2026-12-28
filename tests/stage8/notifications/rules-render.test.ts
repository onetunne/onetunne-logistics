/**
 * Етап 8 (S8-3A): чисті правила сповіщень (без бази) — хто що отримує (types.ts: аудиторія + дозвіл; фінансові,
 * критичні й link_event — лише власник, навіть із підробленим дозволом), діючі налаштування (значення прив'язки поверх
 * типових значень ролі), текст (render.ts: усі види uk / en, усі ключі перекладу є, перелік «… та ще N», екранування,
 * кнопки в межах 64 байтів, позначка «із запізненням» звіту — понад 3 год), час Києва (тихі години, перехід на літній
 * час, розбір ГГ:ХХ). Дані вигадані.
 */
import { describe, expect, it } from "vitest";
import { makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { AUTOCONFIG_JOB } from "~/modules/autoconfig/jobs";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { utf8Bytes } from "~/modules/messenger/callbacks";
import { NOTIFICATION_SOURCES, NOTIFICATION_TYPES, OUTBOX_KINDS, type OutboxKind } from "~/modules/messenger/constants";
import { OUTBOX_PAYLOADS, type OutboxPayloads } from "~/modules/messenger/notifications/payloads";
import { DAILY_REPORT_LATE_MS, GROUPABLE_KINDS, RENDER_MAX_LINES, jobLabel, renderNotification } from "~/modules/messenger/notifications/render";
import { addDaysIso, isQuietHours, kyivClock, kyivMoment, parseReportTime } from "~/modules/messenger/notifications/time";
import {
  canReceiveKind,
  canReceiveType,
  effectivePrefs,
  NOTIFICATION_RULES,
  typeEnabledFor,
  typeForSource,
  visibleNotificationTypes,
} from "~/modules/messenger/notifications/types";
import { makeT } from "~/i18n";
import { esc } from "~/modules/messenger/render";
import { MONITORING_JOB } from "~/modules/monitoring/jobs";
import { SHIPMENTS_JOB } from "~/modules/shipments/jobs";

const OWNER = makeActor({ id: "shopify:1", displayName: "Owner", role: "owner" });
const STAFF = makeActor({ id: "shopify:2", displayName: "Staff", role: "staff" });
/** Підроблений працівник: дозволи власника в наборі, але роль staff. */
const FORGED: Actor = { ...STAFF, permissions: new Set([...OWNER.permissions]) };
const NO_WAREHOUSE = makeActor({ id: "shopify:3", displayName: "S", role: "staff", overrides: { revoke: ["warehouse.view"] } });
const INACTIVE: Actor = { ...STAFF, permissions: new Set() };
const PREFS = { enabled: {}, dailyReportTime: "21:00", dailyReportDay: "today" as const };

const U = () => crypto.randomUUID();
const order = (n = "#1001", country: string | null = "DE") => ({ orderId: U(), orderNumber: n, country });

/** Вигадані дані звіту (форма ReportData, яку читає formatFinanceReportText). */
const REPORT_DATA = {
  profitLabel: "profit_after_recorded_costs",
  includesTestOrders: false,
  metrics: { turnover: "1250.00", refunds: "0.00", netRevenue: "1250.00", grossProfit: "800.00", grossMargin: "64.0", profitFact: null, profitForecast: "500.00", averageCheckFact: "625.00", averageCheckFactOrders: 2 },
  completeness: { orders: 2, final: 0, preliminary: 2, incomplete: 0, missingByComponent: {}, unconverted: [] },
  shipping: { waybills: 2, withActual: 0, averageCost: null },
  returns: { cases: 0, returnRatePct: "0.0" },
  top: { products: [{ key: "OT-BG-BLK", label: "Bugel", orders: 2, netRevenue: "1250.00", profit: "500.00", margin: "40.0", state: "forecast" }], countries: [], partners: [] },
};

/** По одному коректному payload кожного виду. */
function samples(): { [K in OutboxKind]: OutboxPayloads[K] } {
  return {
    new_order: { ...order(), items: 2, test: false },
    address_problem: { ...order(), issueId: U(), code: "POSTAL_CODE_INVALID" },
    waybill_error: { ...order(), shipmentId: U(), status: "failed", reason: "rejected" },
    delivery_delay: { ...order(), delay: "tracking_stale", hours: 168 },
    parcel_returned: { ...order(), source: "case", caseId: U(), kind: "customer_return", reason: "size_or_fit" },
    low_stock: { alertId: U(), stockItemId: U(), alertKind: "out_of_stock", label: "Bugel G4 <black> & co", onHand: 0, reserved: 2, available: -2, threshold: 5 },
    production_ready: { receiptId: U(), batchId: U(), batchNumber: "PB-2026-0001", good: 40, defective: 2, status: "received" },
    refund: { ...order(), refundId: U(), amount: "25.50", currency: "EUR" },
    daily_finance_report: { date: "2026-12-01", day: "today", time: "21:00", slotAt: kyivMoment("2026-12-01", "21:00").toISOString(), currency: "UAH", data: REPORT_DATA },
    system_error: { source: "job", jobId: U(), jobType: "finance.sync_order", attempts: 6 },
    picking_card: {
      ...order(),
      priority: 1,
      items: [{ lineId: U(), title: "Bugel G4 <black> & co", variant: "BMW F30 / Black", sku: "OT-BG-BLK", quantity: 2, imageUrl: "https://cdn.shopify.com/s/files/1/demo/bugel.jpg" }],
      kit: [{ name: "Mounting kit", quantity: 1 }],
      box: { name: "Box 44×14×7", code: "BOX-44" },
      notes: ["customer_note", "high_priority"],
      test: false,
    },
    problem_alert: { issueId: U(), code: "MONITOR_NO_WAYBILL", ...order(), priority: 2, level: 1, change: "new", value: 30, threshold: 24, integration: null },
    daily_ops_report: {
      day: "2026-12-01",
      builtAt: kyivMoment("2026-12-01", "20:00").toISOString(),
      newPaid: 3,
      noWaybill: 1,
      notHandedOver: 2,
      inTransit: 4,
      customs: 1,
      delivered: 2,
      returned: 0,
      packedToday: 3,
      problems: { critical: 0, high: 1, normal: 2, low: 0 },
      integrationErrors: 0,
    },
    action_result: { operationId: U(), bulkKind: "waybills.create", status: "completed", total: 5, done: 5, alreadyExists: 0, skipped: 0, failed: 0 },
    link_event: { linkId: U(), role: "staff", event: "linked" },
  };
}

describe("who receives what (types.ts)", () => {
  it("finance types, refunds, system errors and link events — owner only; a forged staff actor with owner permissions gets none", () => {
    for (const kind of ["refund", "daily_finance_report", "system_error", "link_event"] as const) {
      expect(canReceiveKind(OWNER, kind), kind).toBe(true);
      expect(canReceiveKind(STAFF, kind), kind).toBe(false);
      expect(canReceiveKind(FORGED, kind), `forged ${kind}`).toBe(false);
    }
    for (const type of NOTIFICATION_TYPES) expect(canReceiveType(INACTIVE, type), type).toBe(false);
    expect(canReceiveKind(INACTIVE, "action_result")).toBe(false);
  });

  it("visible types by role and permission; low stock / production need warehouse.view", () => {
    expect(visibleNotificationTypes(OWNER)).toEqual([...NOTIFICATION_TYPES]);
    expect(visibleNotificationTypes(STAFF)).toEqual(["new_order", "address_problem", "waybill_error", "delivery_delay", "parcel_returned", "low_stock", "production_ready", "picking_card"]);
    expect(visibleNotificationTypes(NO_WAREHOUSE)).toEqual(["new_order", "address_problem", "waybill_error", "delivery_delay", "parcel_returned", "picking_card"]);
    expect(visibleNotificationTypes(INACTIVE)).toEqual([]);
    for (const t of NOTIFICATION_TYPES) {
      const r = NOTIFICATION_RULES[t];
      expect(r.type).toBe(t);
      if (r.audience === "owner") expect(r.defaults.staff, t).toBe(false);
      expect(r.amounts, t).toBe(t === "refund" || t === "daily_finance_report");
    }
  });

  it("effective settings: the link's values over the role defaults; a type the actor cannot receive is always off", () => {
    // Власнику типово все, крім карток комплектації (їх отримують працівники складу; власник може ввімкнути) і затримок
    // (delivery_delay): ті самі ситуації з порогами власника приходять зведенням проблем (problem_alert).
    const ownerOff = new Set(["picking_card", "delivery_delay"]);
    expect(effectivePrefs(PREFS, OWNER).enabled).toEqual(Object.fromEntries(NOTIFICATION_TYPES.map((t) => [t, !ownerOff.has(t)])));
    const staff = effectivePrefs({ ...PREFS, enabled: { new_order: false, refund: true } }, STAFF);
    expect(staff.enabled.new_order).toBe(false);
    expect(staff.enabled.refund).toBe(false);
    expect(staff.enabled.low_stock).toBe(true);
    expect(typeEnabledFor({ ...PREFS, enabled: { system_error: true } }, FORGED, "system_error")).toBe(false);
  });

  it("the picking card replaces «🆕 New order» by default: one message per order (E2E finding); an explicit choice wins", () => {
    // Працівник складу (packing.perform) типово отримує картку комплектації — окреме «Нове замовлення» вимкнено.
    expect(STAFF.permissions.has("packing.perform")).toBe(true);
    expect(effectivePrefs(PREFS, STAFF).enabled.picking_card).toBe(true);
    expect(effectivePrefs(PREFS, STAFF).enabled.new_order).toBe(false);
    expect(typeEnabledFor(PREFS, STAFF, "new_order")).toBe(false);
    // Картку вимкнено — «Нове замовлення» знову типово увімкнено (інформація про нові замовлення не губиться).
    expect(typeEnabledFor({ ...PREFS, enabled: { picking_card: false } }, STAFF, "new_order")).toBe(true);
    // Явний вибір переважає: можна отримувати обидва.
    expect(typeEnabledFor({ ...PREFS, enabled: { new_order: true } }, STAFF, "new_order")).toBe(true);
    // Власник типово без карток — «Нове замовлення» лишається; увімкнув картки — «Нове замовлення» типово вимкнено.
    expect(typeEnabledFor(PREFS, OWNER, "new_order")).toBe(true);
    expect(typeEnabledFor({ ...PREFS, enabled: { picking_card: true } }, OWNER, "new_order")).toBe(false);
    // Без права пакування картки недоступні — «Нове замовлення» типово увімкнено.
    const viewer: Actor = { ...STAFF, permissions: new Set([...STAFF.permissions].filter((p) => p !== "packing.perform")) };
    expect(typeEnabledFor(PREFS, viewer, "new_order")).toBe(true);
  });

  it("one source — one type (the daily reports have no source: they are scheduled)", () => {
    const types = NOTIFICATION_SOURCES.map(typeForSource);
    expect(new Set(types).size).toBe(NOTIFICATION_SOURCES.length);
    expect([...types, "daily_finance_report", "daily_ops_report"].sort()).toEqual([...NOTIFICATION_TYPES].sort());
  });
});

describe("rendering (render.ts)", () => {
  const now = kyivMoment("2026-12-01", "21:05");

  it("every kind renders in uk and en with no raw translation keys; samples satisfy the strict payload schemas", () => {
    const s = samples();
    for (const kind of OUTBOX_KINDS) {
      expect(OUTBOX_PAYLOADS[kind].safeParse(s[kind]).success, kind).toBe(true);
      for (const locale of ["uk", "en"] as const) {
        const r = renderNotification(kind, [s[kind]] as never, { locale, now, linkLabels: new Map([[(s.link_event as { linkId: string }).linkId, "@fictional"]]) });
        expect(r.html.length, `${kind} ${locale}`).toBeGreaterThan(10);
        expect(r.html, `${kind} ${locale}`).not.toMatch(/bot\.notify\.|issue\.[A-Z]|returns\.(kind|reason)\.|stockAlert\.|productionStatus\.|bulkOp\./);
        for (const b of (r.buttons ?? []).flat()) expect(utf8Bytes(b.callback ?? ""), `${kind} button`).toBeLessThanOrEqual(64);
      }
    }
  });

  it("all dynamic translation keys exist in uk and en", () => {
    const keys = [
      ...[...GROUPABLE_KINDS].flatMap((k) => [`bot.notify.msg.${k}.one`, `bot.notify.msg.${k}.many`]),
      ...NOTIFICATION_TYPES.map((t) => `bot.notify.type.${t}`),
      ...["rejected", "not_created", "manual_review"].map((r) => `bot.notify.msg.waybill_error.reason.${r}`),
      ...["waiting_waybill", "waiting_handover", "tracking_stale", "delivery_problem"].map((k) => `bot.notify.msg.delivery_delay.kind.${k}`),
      ...["today", "yesterday"].flatMap((d) => [`bot.notify.day.${d}`, `bot.notify.dayButton.${d}`]),
      "shopify.jobs.type.messenger.notify",
      "shopify.jobs.type.messenger.outbox",
    ];
    for (const locale of ["uk", "en"] as const) expect(keys.filter((k) => !DICTIONARIES[locale][k]), locale).toEqual([]);
  });

  it("several events of one kind → one message with a header count and «… and N more» after the limit", () => {
    const many = Array.from({ length: RENDER_MAX_LINES + 3 }, (_, i) => ({ ...order(`#${2000 + i}`), items: 1, test: false }));
    const r = renderNotification("new_order", many, { locale: "uk", now });
    expect(r.html).toContain(`Нові замовлення: ${RENDER_MAX_LINES + 3}`);
    expect(r.html).toContain("… та ще 3");
    expect(r.html).toContain("#2000");
    expect(r.html).not.toContain(`#${2000 + RENDER_MAX_LINES}`);
    expect(r.buttons).toEqual([[{ text: "🆕 Нові замовлення", callback: "o:new" }]]);
    // Кілька проблем одного замовлення — один рядок.
    const o = order("#3001");
    const p = renderNotification(
      "address_problem",
      [
        { ...o, issueId: U(), code: "POSTAL_CODE_INVALID" },
        { ...o, issueId: U(), code: "PHONE_INVALID" },
      ],
      { locale: "uk", now },
    );
    expect(p.html).toContain("⚠️ Проблема з даними доставки");
    expect((p.html.match(/#3001/g) ?? []).length).toBe(1);
    expect(p.buttons![0]![0]!.callback).toBe(`o:c:${o.orderId}`);
  });

  it("dynamic values are escaped; amounts only where allowed; a refund button only for route-safe order numbers", () => {
    const low = renderNotification("low_stock", [samples().low_stock], { locale: "en", now });
    expect(low.html).toContain("Bugel G4 &lt;black&gt; &amp; co");
    const refund = renderNotification("refund", [{ ...order("#1001"), refundId: U(), amount: "25.50", currency: "EUR" }], { locale: "uk", now });
    expect(refund.html).toContain("25,50");
    expect(refund.buttons).toEqual([[{ text: "💰 Прибуток замовлення", callback: "f:o:#1001" }]]);
    const odd = renderNotification("refund", [{ ...order("№ 1001/A"), refundId: U(), amount: "1.00", currency: "EUR" }], { locale: "uk", now });
    expect(odd.buttons).toBeUndefined();
    expect(odd.html).toContain("№ 1001/A");
    expect(jobLabel("finance.sync_order", makeT("uk"))).not.toBe("finance.sync_order");
    expect(jobLabel("custom.unknown", makeT("uk"))).toBe("custom.unknown");
  });

  it("a background job is named as on the sync page — also monitoring, shipments and automatic settings", () => {
    for (const [type, key] of [
      [MONITORING_JOB.detect, "monitoring.detect"],
      [SHIPMENTS_JOB.reconcileStuck, "shipments.reconcileStuck"],
      [AUTOCONFIG_JOB.run, "settings.run"],
      [FINANCE_JOB.syncOrder, "finance.syncOrder"],
    ] as const) {
      for (const locale of ["uk", "en"] as const) {
        const label = DICTIONARIES[locale][`shopify.jobs.type.${key}`];
        expect(label, `${locale} ${key}`).toBeTruthy();
        expect(jobLabel(type, makeT(locale)), `${locale} ${type}`).toBe(label);
      }
    }
    const alert = renderNotification("system_error", [{ source: "job", jobId: U(), jobType: MONITORING_JOB.detect, attempts: 6 }], { locale: "uk", now });
    expect(alert.html).toContain(esc(DICTIONARIES.uk["shopify.jobs.type.monitoring.detect"]!));
    expect(alert.html).not.toContain(MONITORING_JOB.detect);
  });

  it("daily report: «sent late» only when more than 3 h after the report time", () => {
    const p = samples().daily_finance_report;
    const slot = new Date(p.slotAt);
    const onTime = renderNotification("daily_finance_report", [p], { locale: "uk", now: new Date(slot.getTime() + DAILY_REPORT_LATE_MS) });
    expect(onTime.html).not.toContain("із запізненням");
    const late = renderNotification("daily_finance_report", [p], { locale: "uk", now: new Date(slot.getTime() + DAILY_REPORT_LATE_MS + 1) });
    expect(late.html).toContain("Надіслано із запізненням");
    expect(late.html).toContain("21:00 01.12.2026");
    const plain = late.html.replace(/\u00A0/g, " ");
    expect(plain).toContain("Оборот: 1 250,00 грн");
    expect(plain).toContain("≈ Прогноз: 500,00 грн");
    expect(() => renderNotification("daily_finance_report", [p, p], { locale: "uk", now })).toThrow(/not groupable/);
    // Пошкоджені / іншої версії дані звіту — рядок «не вдалося прочитати», а не збій відправника.
    const broken = renderNotification("daily_finance_report", [{ ...p, data: { metrics: "x" } }], { locale: "uk", now });
    expect(broken.html).toContain(esc(makeT("uk")("financeCommands.report.unreadable")));
  });
});

describe("Kyiv time (time.ts)", () => {
  it("quiet hours 22:00–08:00; local date / time; report time moments across the DST change", () => {
    expect(isQuietHours(kyivMoment("2026-12-01", "21:59"))).toBe(false);
    expect(isQuietHours(kyivMoment("2026-12-01", "22:00"))).toBe(true);
    expect(isQuietHours(kyivMoment("2026-12-02", "07:59"))).toBe(true);
    expect(isQuietHours(kyivMoment("2026-12-02", "08:00"))).toBe(false);
    // Зима: UTC+2; літо: UTC+3 (перехід — остання неділя березня 2026, 29.03).
    expect(kyivMoment("2026-12-01", "21:00").toISOString()).toBe("2026-12-01T19:00:00.000Z");
    expect(kyivMoment("2026-07-01", "21:00").toISOString()).toBe("2026-07-01T18:00:00.000Z");
    expect(kyivMoment("2026-03-29", "21:00").toISOString()).toBe("2026-03-29T18:00:00.000Z");
    expect(kyivMoment("2026-03-28", "21:00").toISOString()).toBe("2026-03-28T19:00:00.000Z");
    expect(kyivClock(new Date("2026-12-01T22:30:00Z"))).toEqual({ date: "2026-12-02", time: "00:30", hour: 0, minute: 30 });
    expect(addDaysIso("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("report time input: «7:30», «07.30», «0730» → 07:30; invalid → null", () => {
    for (const v of ["7:30", "07:30", "07.30", "0730", " 7:30 "]) expect(parseReportTime(v), v).toBe("07:30");
    for (const v of ["24:00", "25:61", "7", "730", "сьогодні", "", "07:3", "12:60"]) expect(parseReportTime(v), v).toBeNull();
    expect(parseReportTime("00:00")).toBe("00:00");
    expect(parseReportTime("23:59")).toBe("23:59");
  });
});
