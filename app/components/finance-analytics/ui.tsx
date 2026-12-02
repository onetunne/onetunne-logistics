/**
 * Етап 6, WP8: спільні елементи сторінок аналітики й фінансової панелі (docs/stage6-design.md §18.3): стилі розкладок
 * (ПК ≥ 1024 / планшет 768–1023 / телефон 320–390, світла й темна теми через токени UI-кіту), плитка нефінансового
 * показника (відсоток, кількість), горизонтальні смуги рейтингу (inline, без бібліотек), підписи відрізків.
 * Відсутнє — «—» з поясненням, ніколи 0; прогноз — «≈» і підпис, колір — лише разом із текстом.
 */
import type { ReactNode } from "react";
import { Link } from "react-router";
import { MarkerBadge } from "~/components/finance/marker-badge";
import type { CompletenessMarker } from "~/domain/finance";
import { type Locale, type TFunction } from "~/i18n";
import { formatIsoDate, formatPercent } from "~/lib/format";
import { isoWeekOf, type Granularity } from "~/lib/periods";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { Card, Text, cx } from "~/ui";
import { DASH, barPercent, moneyText, parseMinor } from "~/components/finance/format-ui";

/** Стилі сторінок WP8 (лише класи `ot-fa-*`; кольори — токени UI-кіту, тож світла й темна теми однакові за будовою). */
export const ANALYTICS_CSS = `
.ot-fa-kpis{display:grid;gap:var(--ot-space-3);grid-template-columns:minmax(0,1fr)}
.ot-fa-kpis--secondary{grid-template-columns:minmax(0,1fr)}
@media (min-width:360px){.ot-fa-kpis--secondary{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:768px){.ot-fa-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1024px){.ot-fa-kpis,.ot-fa-kpis--secondary{grid-template-columns:repeat(4,minmax(0,1fr))}}
.ot-fa-kpis > *{min-width:0}
.ot-fa-main{display:grid;gap:var(--ot-space-4);grid-template-columns:minmax(0,1fr)}
@media (min-width:1024px){.ot-fa-main{grid-template-columns:minmax(0,2fr) minmax(0,1fr)}}
.ot-fa-main > *{min-width:0}
.ot-fa-split{display:grid;gap:var(--ot-space-4);grid-template-columns:minmax(0,1fr)}
@media (min-width:768px){.ot-fa-split{grid-template-columns:repeat(2,minmax(0,1fr))}}
.ot-fa-split > *{min-width:0}
.ot-fa-stat__value{font-size:22px;line-height:28px;font-weight:600;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;margin:0}
.ot-fa-stat__second{font-variant-numeric:tabular-nums;color:var(--ot-color-text-subdued);margin:0;overflow-wrap:anywhere}
.ot-fa-stat__note{color:var(--ot-color-text-subdued);font-size:var(--ot-font-size-caption);margin:0;overflow-wrap:anywhere}
.ot-fa-rank{list-style:none;margin:0;padding:0}
.ot-fa-rank li{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px var(--ot-space-3);padding:var(--ot-space-2) 0;border-bottom:1px solid var(--ot-color-border)}
.ot-fa-rank li:last-child{border-bottom:0}
.ot-fa-rank__label{overflow-wrap:anywhere;min-width:0}
.ot-fa-rank__value{font-variant-numeric:tabular-nums;text-align:end;white-space:nowrap}
.ot-fa-rank__meta{grid-column:1 / -1;color:var(--ot-color-text-subdued);font-size:var(--ot-font-size-caption);overflow-wrap:anywhere}
.ot-fa-rank__track{grid-column:1 / -1;height:4px;border-radius:2px;background:var(--ot-chart-grid);overflow:hidden}
.ot-fa-rank__fill{display:block;height:100%;background:var(--ot-chart-ink)}
.ot-fa-rank__fill.is-negative{background:transparent;border:1px solid var(--ot-chart-ink);box-sizing:border-box}
.ot-fa-table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.ot-fa-table th,.ot-fa-table td{padding:var(--ot-space-2) var(--ot-space-2);border-bottom:1px solid var(--ot-color-border);text-align:end;vertical-align:top}
.ot-fa-table th:first-child,.ot-fa-table td:first-child{text-align:start}
.ot-fa-table thead th{font-weight:600;color:var(--ot-color-text-subdued);font-size:var(--ot-font-size-caption)}
.ot-fa-table tr.is-total td{font-weight:600}
.ot-fa-table tr.is-sub td:first-child{padding-inline-start:var(--ot-space-5);color:var(--ot-color-text-subdued)}
.ot-fa-table tr.is-memo td{color:var(--ot-color-text-subdued)}
.ot-fa-table tr.is-profit td{font-weight:700;border-top:2px solid var(--ot-color-text)}
.ot-fa-scroll{overflow-x:auto;max-width:100%}
.ot-fa-desktop{display:none}
@media (min-width:768px){.ot-fa-desktop{display:block}.ot-fa-mobile{display:none}}
.ot-fa-pnl-list{list-style:none;margin:0;padding:0}
.ot-fa-pnl-list li{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px var(--ot-space-3);padding:var(--ot-space-2) 0;border-bottom:1px solid var(--ot-color-border)}
.ot-fa-pnl-list li.is-total{font-weight:600}
.ot-fa-pnl-list li.is-sub{padding-inline-start:var(--ot-space-4);color:var(--ot-color-text-subdued)}
.ot-fa-pnl-list__value{font-variant-numeric:tabular-nums;text-align:end;white-space:nowrap}
.ot-fa-pnl-list__forecast{grid-column:1 / -1;text-align:end;color:var(--ot-color-text-subdued);font-variant-numeric:tabular-nums}
.ot-fa-attention{list-style:none;margin:0;padding:0;display:grid;gap:var(--ot-space-2)}
.ot-fa-attention li{display:flex;gap:var(--ot-space-2);align-items:baseline;min-height:24px;overflow-wrap:anywhere}
.ot-fa-attention a{min-height:44px;display:inline-flex;align-items:center}
.ot-fa-chip{display:inline-block;padding:0 var(--ot-space-2);border:1px solid var(--ot-color-border-strong);border-radius:999px;font-size:var(--ot-font-size-caption);white-space:nowrap}
.ot-fa-muted{color:var(--ot-color-text-subdued)}
.ot-fa-num{font-variant-numeric:tabular-nums;white-space:nowrap}
`;

/** Стилі сторінки (одним елементом; SSR і гідратація однакові). */
export function AnalyticsStyles() {
  return <style data-ot-fa="" dangerouslySetInnerHTML={{ __html: ANALYTICS_CSS }} />;
}

/** Підпис відрізка (повний — таблиця й підказка; короткий — вісь графіка). */
export function bucketLabels(key: string, g: Granularity, t: TFunction, locale: Locale, from?: string): { label: string; axisLabel: string } {
  switch (g) {
    case "day": {
      const full = formatIsoDate(key, locale);
      return { label: full, axisLabel: full.slice(0, 5) };
    }
    case "week": {
      const w = from ? isoWeekOf(from) : { year: Number(key.slice(0, 4)), week: Number(key.slice(6)) };
      return { label: t(financeLabelKeys.granularity("weekLabel"), { week: w.week, year: w.year }), axisLabel: `${locale === "uk" ? "Т" : "W"}${w.week}` };
    }
    case "month": {
      const full = formatIsoDate(`${key}-01`, locale).slice(3);
      return { label: full, axisLabel: full.length > 5 ? `${full.slice(0, 3)}${full.slice(-2)}` : full };
    }
    case "year":
      return { label: key, axisLabel: key };
  }
}

export interface StatTileProps {
  id: string;
  title: string;
  /** Основне значення (уже відформатоване; null — «—»). */
  value: string | null;
  /** Другий рядок «≈ …» (прогноз) або пояснення. */
  second?: ReactNode;
  note?: ReactNode;
  marker?: CompletenessMarker;
  href?: string;
}

/** Плитка нефінансового показника (рентабельність, кількості) — та сама будова, що KpiTile WP0-UI. */
export function StatTile({ id, title, value, second, note, marker, href }: StatTileProps) {
  return (
    <Card className={cx("ot-kpi", marker && `ot-kpi--${marker}`)} title={href ? <Link to={href}>{title}</Link> : title} actions={marker ? <MarkerBadge marker={marker} /> : undefined}>
      <div className="ot-kpi__body" data-kpi={id}>
        <p className="ot-fa-stat__value" id={`kpi-${id}`}>
          {value ?? DASH}
        </p>
        {second ? <p className="ot-fa-stat__second">{second}</p> : null}
        {note ? <p className="ot-fa-stat__note">{note}</p> : null}
      </div>
    </Card>
  );
}

export interface RankItem {
  key: string;
  label: ReactNode;
  /** Сума (десятковий рядок) для смуги й значення; null — «—». */
  value: string | null;
  currency: string;
  meta?: ReactNode;
  /** Відсоток (рентабельність) поруч із сумою. */
  percent?: string | null;
}

/** Рейтинг: рядок — назва, сума (і %), тонка смуга (частка найбільшого за модулем). */
export function RankList({ items, locale, empty, testId }: { items: readonly RankItem[]; locale: Locale; empty: ReactNode; testId?: string }) {
  if (items.length === 0) {
    return (
      <Text tone="subdued" variant="body-sm">
        {empty}
      </Text>
    );
  }
  let max = 0n;
  for (const i of items) {
    const v = parseMinor(i.value);
    if (v !== null && (v < 0n ? -v : v) > max) max = v < 0n ? -v : v;
  }
  return (
    <ul className="ot-fa-rank" data-testid={testId}>
      {items.map((i) => {
        const v = parseMinor(i.value);
        const w = barPercent(v, max);
        return (
          <li key={i.key} data-key={i.key}>
            <span className="ot-fa-rank__label">{i.label}</span>
            <span className="ot-fa-rank__value">
              {moneyText(i.value, i.currency, locale)}
              {i.percent !== undefined ? ` · ${formatPercent(i.percent, locale)}` : ""}
            </span>
            {i.meta ? <span className="ot-fa-rank__meta">{i.meta}</span> : null}
            <span className="ot-fa-rank__track" aria-hidden="true">
              {w > 0 ? <span className={cx("ot-fa-rank__fill", v !== null && v < 0n && "is-negative")} style={{ width: `${w}%` }} /> : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** «≈ сума» або «—». */
export function forecastText(amount: string | null, currency: string, locale: Locale): string {
  const text = moneyText(amount, currency, locale);
  return text === DASH ? DASH : `≈ ${text}`;
}
