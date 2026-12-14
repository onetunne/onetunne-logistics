/**
 * Контроль доставки — чисті правила (без бази):
 * - діючі пороги (thresholds.ts): для кожного поля окремо — найконкретніший виняток, що має значення:
 *   країна + перевізник > країна > перевізник > виняток без обох > загальний поріг; null — «як загальний»;
 * - рівні (1 — поріг, 2 — удвічі, 3 — утричі) і пріоритети (базовий за кодом + рівень − 1, не вище «Критично»);
 * - пріоритет центру проблем для кодів, яких детектор не створює (effectivePriority);
 * - форма порогів (settings-form.ts): розбір рядків винятків, scopeRequired / duplicate, порожній рядок, коди помилок.
 */
import { describe, expect, it } from "vitest";
import { DELIVERY_MONITOR_CODES, integrationOfFingerprint, integrationOfJobType, isResolvableCode, monitorFingerprint } from "~/modules/monitoring/codes";
import { levelFor, MONITOR_BASE_PRIORITY, priorityFor, severityFor, wholeUnits } from "~/modules/monitoring/conditions";
import {
  monitoringFieldErrorText,
  OVERRIDE_INPUT,
  parseMonitoringForm,
  remapOverrideErrors,
  type MonitoringFormLike,
} from "~/modules/monitoring/settings-form";
import { DAY_MS, effectiveThresholds, HOUR_MS, minThresholdMs, overrideSpecificity } from "~/modules/monitoring/thresholds";
import { effectivePriority } from "~/modules/problems/priority";
import { monitoringSchema, type MonitoringOverride, type MonitoringSettings } from "~/modules/settings/schema";

const base = (patch: Partial<MonitoringSettings> = {}): MonitoringSettings => ({ ...monitoringSchema.parse({}), ...patch });
function ov(o: Partial<MonitoringOverride>): MonitoringOverride {
  return {
    countryCode: "",
    carrierCode: "",
    noWaybillHours: null,
    notHandedOverHours: null,
    customsDays: null,
    staleDays: null,
    deliveryDays: null,
    ...o,
  };
}

describe("effective thresholds (country × carrier)", () => {
  it("defaults: 24 h without a waybill, 48 h not handed over, customs 3 d, stale 3 d, no expected delivery time", () => {
    expect(effectiveThresholds(base(), "DE", "nova_post")).toEqual({
      noWaybillHours: 24,
      notHandedOverHours: 48,
      customsDays: 3,
      staleDays: 3,
      deliveryDays: null,
    });
  });

  it("the most specific matching override wins per field: country + carrier > country > carrier > any", () => {
    const s = base({
      overrides: [
        ov({ customsDays: 9, staleDays: 9 }), // без країни й перевізника
        ov({ carrierCode: "nova_post", customsDays: 7, deliveryDays: 12 }),
        ov({ countryCode: "DE", customsDays: 5 }),
        ov({ countryCode: "DE", carrierCode: "nova_post", customsDays: 4 }),
      ],
    });
    expect(effectiveThresholds(s, "DE", "nova_post")).toMatchObject({ customsDays: 4, staleDays: 9, deliveryDays: 12, noWaybillHours: 24 });
    expect(effectiveThresholds(s, "DE", "test")).toMatchObject({ customsDays: 5, staleDays: 9, deliveryDays: null });
    expect(effectiveThresholds(s, "FR", "nova_post")).toMatchObject({ customsDays: 7, staleDays: 9, deliveryDays: 12 });
    expect(effectiveThresholds(s, "FR", "test")).toMatchObject({ customsDays: 9, staleDays: 9, deliveryDays: null });
    expect(effectiveThresholds(s, null, null)).toMatchObject({ customsDays: 9 });
  });

  it("a null field of a more specific override falls back to the next matching one, then to the general threshold", () => {
    const s = base({
      noWaybillHours: 30,
      overrides: [ov({ countryCode: "US", carrierCode: "nova_post", customsDays: 10 }), ov({ countryCode: "US", noWaybillHours: 72 })],
    });
    expect(effectiveThresholds(s, "US", "nova_post")).toMatchObject({ customsDays: 10, noWaybillHours: 72, staleDays: 3 });
    expect(effectiveThresholds(s, "PL", "nova_post")).toMatchObject({ customsDays: 3, noWaybillHours: 30 });
  });

  it("country is case-insensitive; an override for another country or carrier never applies; an unknown country matches only overrides without a country", () => {
    expect(overrideSpecificity(ov({ countryCode: "de" }), "DE", null)).toBe(3);
    expect(overrideSpecificity(ov({ countryCode: "DE" }), "FR", "nova_post")).toBe(-1);
    expect(overrideSpecificity(ov({ carrierCode: "nova_post" }), "FR", "test")).toBe(-1);
    expect(overrideSpecificity(ov({ countryCode: "DE" }), null, "nova_post")).toBe(-1);
    expect(overrideSpecificity(ov({ carrierCode: "nova_post" }), null, "nova_post")).toBe(2);
    expect(overrideSpecificity(ov({}), null, null)).toBe(1);
  });

  it("two overrides with the same pair: the first in the list applies", () => {
    const s = base({ overrides: [ov({ countryCode: "DE", staleDays: 5 }), ov({ countryCode: "DE", staleDays: 8 })] });
    expect(effectiveThresholds(s, "DE", null).staleDays).toBe(5);
  });

  it("minThresholdMs: the smallest general / override value in ms (SQL pre-filter); delivery not set anywhere → null", () => {
    const s = base({ overrides: [ov({ countryCode: "DE", noWaybillHours: 6 }), ov({ carrierCode: "x", customsDays: 2 })] });
    expect(minThresholdMs(s, "noWaybillHours")).toBe(6 * HOUR_MS);
    expect(minThresholdMs(s, "customsDays")).toBe(2 * DAY_MS);
    expect(minThresholdMs(s, "deliveryDays")).toBeNull();
    expect(minThresholdMs(base({ overrides: [ov({ countryCode: "DE", deliveryDays: 14 })] }), "deliveryDays")).toBe(14 * DAY_MS);
  });
});

describe("levels and priorities", () => {
  it("level 1 from the threshold, 2 from twice, 3 from three times; below the threshold 0; threshold ≤ 0 never applies", () => {
    expect(levelFor(23, 24)).toBe(0);
    expect(levelFor(24, 24)).toBe(1);
    expect(levelFor(47, 24)).toBe(1);
    expect(levelFor(48, 24)).toBe(2);
    expect(levelFor(72, 24)).toBe(3);
    expect(levelFor(10_000, 24)).toBe(3);
    expect(levelFor(5, 0)).toBe(0);
    expect(levelFor(Number.NaN, 3)).toBe(0);
  });

  it("priority = base per code (lost / integration critical, refused / returning high, other monitoring normal) raised by level − 1, capped at critical", () => {
    expect(MONITOR_BASE_PRIORITY.PARCEL_LOST).toBe(3);
    expect(MONITOR_BASE_PRIORITY.INTEGRATION_ERROR).toBe(3);
    expect(MONITOR_BASE_PRIORITY.DELIVERY_REFUSED).toBe(2);
    expect(MONITOR_BASE_PRIORITY.PARCEL_RETURNING).toBe(2);
    expect(priorityFor("MONITOR_NO_WAYBILL", 1)).toBe(1);
    expect(priorityFor("MONITOR_NO_WAYBILL", 2)).toBe(2);
    expect(priorityFor("MONITOR_NO_WAYBILL", 3)).toBe(3);
    expect(priorityFor("DELIVERY_REFUSED", 3)).toBe(3);
    expect(priorityFor("INTEGRATION_ERROR", 1)).toBe(3);
    expect(severityFor("PARCEL_LOST")).toBe("error");
    expect(severityFor("MONITOR_CUSTOMS_STUCK")).toBe("warning");
    expect(wholeUnits(5 * DAY_MS - 1, DAY_MS)).toBe(4);
  });

  it("center priority of other codes: picking at least high, carrier-unknown high, otherwise by severity; monitoring — stored", () => {
    expect(effectivePriority({ code: "PICKING_ITEM_MISSING", severity: "warning", priority: 0 })).toBe(2);
    expect(effectivePriority({ code: "PICKING_PROBLEM", severity: "error", priority: 3 })).toBe(3);
    expect(effectivePriority({ code: "CARRIER_RESULT_UNKNOWN", severity: "error", priority: 1 })).toBe(2);
    expect(effectivePriority({ code: "POSTAL_CODE_INVALID", severity: "error", priority: 1 })).toBe(1);
    expect(effectivePriority({ code: "EMAIL_INVALID", severity: "warning", priority: 1 })).toBe(0);
    expect(effectivePriority({ code: "MONITOR_CUSTOMS_STUCK", severity: "warning", priority: 3 })).toBe(3);
  });

  it("fingerprints and integrations: one open issue per condition; job types map to integrations", () => {
    expect(monitorFingerprint("MONITOR_NO_WAYBILL", "o-1")).toBe("monitor:MONITOR_NO_WAYBILL:o-1");
    expect(integrationOfFingerprint("monitor:INTEGRATION_ERROR:carrier")).toBe("carrier");
    expect(integrationOfFingerprint("monitor:INTEGRATION_ERROR:fax")).toBeNull();
    expect(integrationOfJobType("shopify.sync_order")).toBe("shopify");
    expect(integrationOfJobType("inventory.push")).toBe("shopify");
    expect(integrationOfJobType("tracking.poll")).toBe("carrier");
    expect(integrationOfJobType("messenger.outbox")).toBe("telegram");
    expect(integrationOfJobType("monitoring.detect")).toBeNull();
    expect(integrationOfJobType("bulk.run")).toBeNull();
    for (const code of DELIVERY_MONITOR_CODES) expect(isResolvableCode(code)).toBe(true);
    expect(isResolvableCode("INTEGRATION_ERROR")).toBe(true);
    expect(isResolvableCode("PICKING_ITEM_MISSING")).toBe(true);
    expect(isResolvableCode("POSTAL_CODE_INVALID")).toBe(false);
  });
});

/** FormData-подібне з повторюваними полями. */
function form(fields: Array<[string, string]>): MonitoringFormLike {
  const fd = new FormData();
  for (const [k, v] of fields) fd.append(k, v);
  return fd;
}

const GENERAL: Array<[string, string]> = [
  ["enabled", "on"],
  ["noWaybillHours", "24"],
  ["notHandedOverHours", "48"],
  ["customsDays", "3"],
  ["staleDays", "3"],
  ["deliveryDays", ""],
  ["renotifyHours", "24"],
];

function row(values: Partial<Record<keyof typeof OVERRIDE_INPUT, string>>): Array<[string, string]> {
  return (Object.keys(OVERRIDE_INPUT) as Array<keyof typeof OVERRIDE_INPUT>).map((k) => [OVERRIDE_INPUT[k], values[k] ?? ""]);
}

describe("thresholds form parsing (pure)", () => {
  it("general fields, checkboxes by presence, empty optional → null; empty override rows are skipped", () => {
    const parsed = parseMonitoringForm(
      form([...GENERAL, ...row({}), ...row({ countryCode: "de", noWaybillHours: "36" }), ...row({ carrierCode: "nova_post", deliveryDays: "14" })]),
      base(),
    );
    expect(parsed.errors).toEqual({});
    expect(parsed.input).toMatchObject({ enabled: true, dailyReport: false, noWaybillHours: 24, deliveryDays: null, renotifyHours: 24 });
    expect(parsed.input.overrides).toEqual([
      { countryCode: "DE", carrierCode: "", noWaybillHours: 36, notHandedOverHours: null, customsDays: null, staleDays: null, deliveryDays: null },
      { countryCode: "", carrierCode: "nova_post", noWaybillHours: null, notHandedOverHours: null, customsDays: null, staleDays: null, deliveryDays: 14 },
    ]);
    // Рядки форми 1 і 2 (рядок 0 порожній) → індекси 0 і 1 збереженого масиву.
    expect(parsed.formIndex).toEqual([1, 2]);
  });

  it("thresholds without a country and a carrier → scopeRequired; a repeated pair → duplicate (by form row)", () => {
    const parsed = parseMonitoringForm(
      form([...GENERAL, ...row({ customsDays: "5" }), ...row({ countryCode: "PL" }), ...row({ countryCode: "pl", staleDays: "4" })]),
      base(),
    );
    expect(parsed.errors).toEqual({ "overrides.0.countryCode": "scopeRequired", "overrides.2.countryCode": "duplicate" });
  });

  it("non-digits never become a number (the schema rejects the field); schema errors are mapped back to form rows", () => {
    const parsed = parseMonitoringForm(form([...GENERAL.filter(([k]) => k !== "customsDays"), ["customsDays", "2.5"], ...row({}), ...row({ countryCode: "DE", staleDays: "abc" })]), base());
    expect(Number.isNaN(parsed.input.customsDays)).toBe(true);
    const overrides = parsed.input.overrides as Array<Record<string, unknown>>;
    expect(Number.isNaN(overrides[0]!.staleDays)).toBe(true);
    expect(remapOverrideErrors({ "overrides.0.staleDays": "x", customsDays: "y" }, parsed.formIndex)).toEqual({ "overrides.1.staleDays": "x", customsDays: "y" });
  });

  it("error texts: range with limits, country, carrier, duplicate, scope, too many", () => {
    expect(monitoringFieldErrorText("customsDays", "Number must be ≤ 60")).toEqual({ key: "monitoring.settings.error.range", params: { min: 1, max: 60 } });
    expect(monitoringFieldErrorText("renotifyHours", "x")).toEqual({ key: "monitoring.settings.error.range", params: { min: 1, max: 168 } });
    expect(monitoringFieldErrorText("overrides.3.noWaybillHours", "x")).toEqual({ key: "monitoring.settings.error.range", params: { min: 1, max: 720 } });
    expect(monitoringFieldErrorText("overrides.1.countryCode", "Invalid")).toEqual({ key: "monitoring.settings.error.country" });
    expect(monitoringFieldErrorText("overrides.1.countryCode", "duplicate").key).toBe("monitoring.settings.error.duplicate");
    expect(monitoringFieldErrorText("overrides.1.countryCode", "scopeRequired").key).toBe("monitoring.settings.error.scopeRequired");
    expect(monitoringFieldErrorText("overrides.1.carrierCode", "Invalid").key).toBe("monitoring.settings.error.carrier");
    expect(monitoringFieldErrorText("overrides", "too big")).toEqual({ key: "monitoring.settings.error.tooMany", params: { max: 50 } });
  });
});
