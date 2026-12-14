/**
 * Діючі пороги контролю доставки для замовлення (країна доставки × перевізник) — ЧИСТИЙ модуль (сторінка налаштувань,
 * детектор, тести).
 *
 * Правило: для КОЖНОГО поля окремо береться значення найконкретнішого винятку, що підходить і має це поле
 * (не null): країна + перевізник > країна > перевізник > виняток без країни й перевізника > загальний поріг.
 * Поле винятку null — «як загальний» (переходить до менш конкретного винятку). Однакові винятки (та сама пара країна ×
 * перевізник) — діє перший у списку (форма налаштувань такі пари не зберігає).
 */
import type { MonitoringOverride, MonitoringSettings } from "~/modules/settings/schema";

export const THRESHOLD_KEYS = ["noWaybillHours", "notHandedOverHours", "customsDays", "staleDays", "deliveryDays"] as const;
export type ThresholdKey = (typeof THRESHOLD_KEYS)[number];

export interface EffectiveThresholds {
  noWaybillHours: number;
  notHandedOverHours: number;
  customsDays: number;
  staleDays: number;
  /** null — очікуваний термін доставки не задано (перевірка терміну не виконується). */
  deliveryDays: number | null;
}

/** Одиниця порогу: години або дні. */
export const THRESHOLD_UNITS: Readonly<Record<ThresholdKey, "h" | "d">> = {
  noWaybillHours: "h",
  notHandedOverHours: "h",
  customsDays: "d",
  staleDays: "d",
  deliveryDays: "d",
};

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

export function unitMs(unit: "h" | "d"): number {
  return unit === "h" ? HOUR_MS : DAY_MS;
}

/** Конкретність винятку для замовлення: 4 — країна + перевізник, 3 — країна, 2 — перевізник, 1 — без обох; -1 — не підходить. */
export function overrideSpecificity(o: Pick<MonitoringOverride, "countryCode" | "carrierCode">, country: string | null, carrier: string | null): number {
  const c = (o.countryCode ?? "").trim().toUpperCase();
  const k = (o.carrierCode ?? "").trim();
  if (c && c !== (country ?? "").toUpperCase()) return -1;
  if (k && k !== (carrier ?? "")) return -1;
  if (c && k) return 4;
  if (c) return 3;
  if (k) return 2;
  return 1;
}

/** Діючі пороги для країни доставки й перевізника (null — невідомо: підходять лише винятки без цього поля). */
export function effectiveThresholds(settings: Pick<MonitoringSettings, ThresholdKey | "overrides">, country: string | null, carrier: string | null): EffectiveThresholds {
  const matching = settings.overrides
    .map((o, index) => ({ o, index, rank: overrideSpecificity(o, country, carrier) }))
    .filter((m) => m.rank >= 0)
    // Найконкретніший першим; за однакової конкретності — перший у списку.
    .sort((a, b) => b.rank - a.rank || a.index - b.index);
  const pick = (key: ThresholdKey): number | null => {
    for (const m of matching) {
      const v = m.o[key];
      if (typeof v === "number") return v;
    }
    return settings[key];
  };
  const required = (key: Exclude<ThresholdKey, "deliveryDays">): number => pick(key) ?? settings[key];
  return {
    noWaybillHours: required("noWaybillHours"),
    notHandedOverHours: required("notHandedOverHours"),
    customsDays: required("customsDays"),
    staleDays: required("staleDays"),
    deliveryDays: pick("deliveryDays"),
  };
}

/**
 * Найменший поріг поля серед загального й усіх винятків (у мс) — попередній відбір рядків у SQL (точний поріг кожного
 * замовлення — effectiveThresholds). null — поле ніде не задано (deliveryDays).
 */
export function minThresholdMs(settings: Pick<MonitoringSettings, ThresholdKey | "overrides">, key: ThresholdKey): number | null {
  const values = [settings[key], ...settings.overrides.map((o) => o[key])].filter((v): v is number => typeof v === "number" && v > 0);
  if (values.length === 0) return null;
  return Math.min(...values) * unitMs(THRESHOLD_UNITS[key]);
}
