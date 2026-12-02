/**
 * Етап 6, WP8: таблиця «Прибутки і збитки» (docs/stage6-design.md §2.2, §2.6): стовпці повноти «Остаточні замовлення»,
 * «Попередні (факт + прогноз)», «Без повних даних», «Витрати періоду», «Разом»; рядок прибутку заповнено для «Факт»
 * (остаточні + період) і «≈ Прогноз» (+ попередні), у «Без повних даних» — «—». «Разом» рядка прибутку (S5, R9-36;
 * відхилення §21.5): «Чистий прибуток» (§2.7, profitLabelFor) без попередніх замовлень — саме значення; інакше «Факт X /
 * ≈ Y» — ніколи «—» поряд із підписом «показано чистий прибуток». ПК і планшет — таблиця; телефон
 * — список «Факт» / «≈ Прогноз» (решта стовпців — у розгортанні). Довідкові рядки — окремо, не в прибутку.
 * Назва підсумку — за §2.7 (profitLabel). Порівняння — стовпці «Порівняння», «Δ», «Δ %» (за потреби).
 */
import { Link } from "react-router";
import type { PnlMemoLine, PnlSubline, ProfitLabel } from "~/domain/finance";
import { PNL_MEMO_LINES } from "~/domain/finance";
import { type Locale, type TFunction } from "~/i18n";
import { formatPercent } from "~/lib/format";
import type { ReportPnlRow } from "~/modules/finance/core/contracts";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { fromMinor, toMinor } from "~/lib/money";
import { Disclosure, VisuallyHidden, cx } from "~/ui";
import { DASH, moneyText } from "~/components/finance/format-ui";
import { forecastText } from "./ui";

const TOTALS = new Set(["T", "NR", "GP"]);
const SUBS = new Set<string>(["discounts_product", "gross_product_sales", "discounts_shipping", "gross_shipping", "batch_cost_adjustments", "return_handling", "profit_from_orders", "period_items"]);
const MEMO = new Set<string>(PNL_MEMO_LINES);

export interface PnlTableProps {
  rows: readonly ReportPnlRow[];
  currency: string;
  profitLabel: ProfitLabel;
  t: TFunction;
  locale: Locale;
  /** Суми періоду порівняння за рядком (Разом). */
  compare?: Readonly<Record<string, { actual: string | null; delta: string | null; deltaPct: string | null }>> | null;
  /** Посилання «Записи» рядка (розгортання до записів). */
  lineHref?: (line: string) => string | null;
  /** Стисло: без довідкових і підрядків (панель). */
  compact?: boolean;
}

function labelOf(line: string, profitLabel: ProfitLabel, t: TFunction): string {
  if (line === "PR") return t(financeLabelKeys.profitLabel(profitLabel));
  return t(financeLabelKeys.pnl(line as PnlMemoLine | PnlSubline));
}

export function PnlTable({ rows, currency, profitLabel, t, locale, compare, lineHref, compact }: PnlTableProps) {
  const m = (v: string | null | undefined) => moneyText(v ?? null, currency, locale);
  const main = rows.filter((r) => !MEMO.has(r.line) && (!compact || !SUBS.has(r.line)));
  const memo = compact ? [] : rows.filter((r) => MEMO.has(r.line));
  const pr = rows.find((r) => r.line === "PR");
  const kind = (line: string) => (line === "PR" ? "is-profit" : TOTALS.has(line) ? "is-total" : SUBS.has(line) ? "is-sub" : MEMO.has(line) ? "is-memo" : "");
  /** «Разом» рядка прибутку (R9-36): значення — лише «Чистий прибуток» без прогнозу, що відрізняється; інакше «Факт X / ≈ Y». */
  const profitTotalCell = (r: ReportPnlRow) => {
    if (profitLabel === "net_profit" && r.actual !== null && (r.forecast === null || r.forecast === undefined || r.forecast === r.actual)) return m(r.actual);
    return t("financeDashboard.pnl.profitTotalSplit", { fact: m(r.actual), forecast: r.forecast === null || r.forecast === undefined ? DASH : forecastText(r.forecast, currency, locale) });
  };
  const prelimCell = (r: ReportPnlRow) => {
    if (!r.columns) return DASH;
    if (r.line === "PR") return r.columns.preliminary === null ? DASH : forecastText(r.columns.preliminary, currency, locale);
    if (r.forecast !== null && r.forecast !== undefined && r.forecast !== "0.00") {
      return forecastText(fromMinor(toMinor(r.columns.preliminary ?? "0.00") + toMinor(r.forecast)), currency, locale);
    }
    return m(r.columns.preliminary);
  };
  const desktop = (
    <div className="ot-fa-scroll ot-fa-desktop">
      <table className="ot-fa-table" data-testid="pnl-table">
        <caption>
          <VisuallyHidden>{t("financeDashboard.pnl.caption")}</VisuallyHidden>
        </caption>
        <thead>
          <tr>
            <th scope="col">{t("financeDashboard.pnl.col.line")}</th>
            <th scope="col">{t("financeDashboard.pnl.col.final")}</th>
            <th scope="col">{t("financeDashboard.pnl.col.preliminary")}</th>
            <th scope="col">{t("financeDashboard.pnl.col.incomplete")}</th>
            <th scope="col">{t("financeDashboard.pnl.col.period")}</th>
            <th scope="col">{t("financeDashboard.pnl.col.total")}</th>
            {compare ? (
              <>
                <th scope="col">{t("financeDashboard.pnl.col.compare")}</th>
                <th scope="col">{t("financeDashboard.pnl.col.delta")}</th>
                <th scope="col">{t("financeDashboard.pnl.col.deltaPct")}</th>
              </>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {[...main, ...memo].map((r) => {
            const c = r.columns;
            const href = lineHref?.(r.line) ?? null;
            const cmp = compare?.[r.line];
            return (
              <tr key={r.line} className={cx(kind(r.line))} data-line={r.line}>
                <td>{href ? <Link to={href} preventScrollReset>{labelOf(r.line, profitLabel, t)}</Link> : labelOf(r.line, profitLabel, t)}</td>
                <td>{m(c?.final)}</td>
                <td>{prelimCell(r)}</td>
                <td>{c && c.incomplete !== null ? m(c.incomplete) : DASH}</td>
                <td>{m(c?.period)}</td>
                <td data-col="total">{r.line === "PR" ? profitTotalCell(r) : c && c.total !== null ? m(c.total) : DASH}</td>
                {compare ? (
                  <>
                    <td>{m(cmp?.actual)}</td>
                    <td>{m(cmp?.delta)}</td>
                    <td>{formatPercent(cmp?.deltaPct ?? null, locale)}</td>
                  </>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
  const mobile = (
    <div className="ot-fa-mobile">
      <ul className="ot-fa-pnl-list" data-testid="pnl-list">
        {main.map((r) => (
          <li key={r.line} className={cx(TOTALS.has(r.line) || r.line === "PR" ? "is-total" : SUBS.has(r.line) ? "is-sub" : "")} data-line={r.line}>
            <span>{labelOf(r.line, profitLabel, t)}</span>
            <span className="ot-fa-pnl-list__value">{m(r.actual)}</span>
            {r.forecast !== null && r.forecast !== undefined && (r.line === "PR" || r.forecast !== "0.00") ? (
              <span className="ot-fa-pnl-list__forecast">{r.line === "PR" ? forecastText(r.forecast, currency, locale) : `${t("financeDashboard.pnl.forecastPart")}: ${forecastText(r.forecast, currency, locale)}`}</span>
            ) : null}
          </li>
        ))}
      </ul>
      {memo.length > 0 ? (
        <Disclosure summary={t("financeDashboard.pnl.memo")}>
          <ul className="ot-fa-pnl-list">
            {memo.map((r) => (
              <li key={r.line} data-line={r.line}>
                <span>{labelOf(r.line, profitLabel, t)}</span>
                <span className="ot-fa-pnl-list__value">{m(r.actual)}</span>
              </li>
            ))}
          </ul>
        </Disclosure>
      ) : null}
    </div>
  );
  return (
    <div className="ot-fa-pnl" data-testid="pnl">
      {desktop}
      {mobile}
      {pr ? (
        <p className="ot-fa-muted" data-testid="pnl-profit-summary">
          {t("financeDashboard.pnl.profitFact", { value: m(pr.actual) })}
          {" · "}
          {t("financeDashboard.pnl.profitForecast", { value: pr.forecast === null ? DASH : forecastText(pr.forecast, currency, locale) })}
        </p>
      ) : null}
    </div>
  );
}
