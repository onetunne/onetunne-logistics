/**
 * Етап 6, WP8: параметри сторінок аналітики й фінансової панелі з запиту (docs/stage6-design.md §12.1, §18.3) — чисті
 * функції. Період: шаблон («Сьогодні» … «Минулий рік») або довільний (≤ 366 днів для днів/тижнів, ≤ 5 років для
 * місяців/років; ≤ 400 відрізків); відрізок — автоматичний (≤ 31 д → день, ≤ 26 тижнів → тиждень, ≤ 3 роки → місяць,
 * інакше рік) або вибраний власником, якщо він допустимий для періоду; порівняння — попередній період або той самий
 * торік. Неприпустиме значення → типове (без винятку): сторінка завжди називає саме той період, за який показано числа.
 */
import {
  COMPARE_MODES,
  GRANULARITIES,
  PERIOD_PRESETS,
  addMonths,
  autoGranularity,
  bucketsFor,
  comparisonRange,
  isAllowedCustomRange,
  monthStart,
  parseIsoDate,
  resolvePreset,
  type CompareMode,
  type DateRange,
  type Granularity,
  type PeriodPreset,
} from "~/lib/periods";

export interface AnalyticsPeriod {
  preset: PeriodPreset;
  range: DateRange;
  granularity: Granularity;
  compare: CompareMode;
  compareRange: DateRange | null;
}

export interface PeriodDefaults {
  preset: Exclude<PeriodPreset, "custom">;
  compare: CompareMode;
}

/** Чи можна показати діапазон з відрізком (≤ 400 відрізків, обмеження довільного періоду). */
export function granularityAllowed(range: DateRange, g: Granularity): boolean {
  if (!isAllowedCustomRange(range, g)) return false;
  try {
    bucketsFor(range, g);
    return true;
  } catch {
    return false;
  }
}

export function analyticsPeriodOf(sp: URLSearchParams, today: string, defaults: PeriodDefaults, prefix = ""): AnalyticsPeriod {
  const raw = sp.get(`${prefix}period`) ?? "";
  let preset: PeriodPreset = (PERIOD_PRESETS as readonly string[]).includes(raw) ? (raw as PeriodPreset) : defaults.preset;
  let range: DateRange;
  if (preset === "custom") {
    const from = parseIsoDate(sp.get(`${prefix}from`));
    const to = parseIsoDate(sp.get(`${prefix}to`));
    const earliest = addMonths(monthStart(today), -12 * 5);
    if (from && to && from <= to && from >= earliest && isAllowedCustomRange({ from, to }, "month")) range = { from, to };
    else {
      preset = defaults.preset;
      range = resolvePreset(defaults.preset, today);
    }
  } else range = resolvePreset(preset, today);
  const gRaw = sp.get(`${prefix}granularity`) ?? "";
  const auto = autoGranularity(range);
  const wanted = (GRANULARITIES as readonly string[]).includes(gRaw) ? (gRaw as Granularity) : auto;
  const granularity = granularityAllowed(range, wanted) ? wanted : granularityAllowed(range, auto) ? auto : "month";
  const cRaw = sp.get(`${prefix}compare`) ?? "";
  const compare = (COMPARE_MODES as readonly string[]).includes(cRaw) ? (cRaw as CompareMode) : defaults.compare;
  return { preset, range, granularity, compare, compareRange: compare === "none" ? null : comparisonRange(range, compare) };
}

/** Валюта показу з запиту: лише з дозволених (валюта звітності + валюти показу), інакше — валюта звітності. */
export function currencyOf(sp: URLSearchParams, allowed: readonly string[], fallback: string, name = "currency"): string {
  const c = (sp.get(name) ?? "").trim().toUpperCase();
  return allowed.includes(c) ? c : fallback;
}

/** Вкладки аналітики (§12.1, §18.2 `?tab=`). */
export const ANALYTICS_TABS = ["profit", "products", "countries", "sales", "returns", "delivery", "forecast", "compare"] as const;
export type AnalyticsTab = (typeof ANALYTICS_TABS)[number];

export function analyticsTabOf(sp: URLSearchParams): AnalyticsTab {
  const t = sp.get("tab") ?? "";
  return (ANALYTICS_TABS as readonly string[]).includes(t) ? (t as AnalyticsTab) : "profit";
}

/** Шаблони порівняння вкладки «Порівняння» (§12.2): цей місяць vs минулий, vs торік, рік до дати vs торік. */
export const COMPARE_TEMPLATES = ["monthVsPrevious", "monthVsLastYear", "ytdVsLastYear", "custom"] as const;
export type CompareTemplate = (typeof COMPARE_TEMPLATES)[number];

export function compareTemplateOf(sp: URLSearchParams): CompareTemplate | null {
  const t = sp.get("template") ?? "";
  return (COMPARE_TEMPLATES as readonly string[]).includes(t) ? (t as CompareTemplate) : null;
}

/** Діапазони шаблону порівняння (дати Києва). */
export function templateRanges(t: Exclude<CompareTemplate, "custom">, today: string): { current: DateRange; base: DateRange } {
  switch (t) {
    case "monthVsPrevious": {
      const current = resolvePreset("thisMonth", today);
      const prev = addMonths(monthStart(today), -1);
      // Та сама кількість днів попереднього місяця (обрізано до його кінця).
      const len = Number(current.to.slice(8, 10));
      const prevEnd = resolvePreset("lastMonth", today).to;
      const day = Math.min(len, Number(prevEnd.slice(8, 10)));
      return { current, base: { from: prev, to: `${prev.slice(0, 8)}${String(day).padStart(2, "0")}` } };
    }
    case "monthVsLastYear": {
      const current = resolvePreset("thisMonth", today);
      return { current, base: comparisonRange(current, "lastYear") };
    }
    case "ytdVsLastYear": {
      const current = resolvePreset("thisYear", today);
      return { current, base: comparisonRange(current, "lastYear") };
    }
  }
}
