/**
 * Етап 6, WP8: таблиця «Прибутки і збитки» (docs/stage6-design.md §2.2, §2.6): стовпці повноти «Остаточні замовлення»,
 * «Попередні (факт + прогноз)», «Без повних даних», «Витрати періоду», «Разом»; рядок прибутку заповнено для «Факт»
 * (остаточні + період) і «≈ Прогноз» (+ попередні), у «Без повних даних» — «—». «Разом» рядка прибутку (S5, R9-36;
 * відхилення §21.5): «Чистий прибуток» (§2.7, profitLabelFor) без попередніх замовлень — саме значення; інакше «Факт X /
 * ≈ Y» — ніколи «—» поряд із підписом «показано чистий прибуток». ПК і планшет — таблиця; телефон
 * — список «Факт» / «≈ Прогноз» (решта стовпців — у розгортанні). Довідкові рядки — окремо, не в прибутку.
 * Назва підсумку — за §2.7 (profitLabel). Порівняння — стовпці «Порівняння», «Δ», «Δ %» (за потреби).
 * «Разом» рядка витрати без факту (S5c, R9-37 / §8.6; відхилення §21.5): число лишається сумою фактів (0,00 — рядки
 * складаються в GP і PR, E2E перераховує стовпці), але якщо факт 0,00, а рядок має ≈ прогноз (стовпець «Попередні») або
 * «Немає даних» (`completeness.missingByComponent` складника рядка), поруч — той самий маркер, що на панелі: значок
 * «Немає даних» і «немає факту (N замовлень …)» (N — з `completeness`, як на панелі; без нього — без числа). Так 0,00
 * ніколи не подається як відомий нуль. Те саме — у списку телефона.
 */
import { Link } from "react-router";
import type { OrderComponent, PnlMemoLine, PnlSubline, ProfitLabel } from "~/domain/finance";
import { PNL_MEMO_LINES } from "~/domain/finance";
import { type Locale, type TFunction } from "~/i18n";
import { formatPercent } from "~/lib/format";
import { COMPONENT_LINE } from "~/modules/finance-analytics/pnl-part";
import type { ReportPnlRow } from "~/modules/finance/core/contracts";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import type { CompletenessSummary } from "~/modules/finance/core/states";
import { fromMinor, toMinor } from "~/lib/money";
import { Badge, Disclosure, VisuallyHidden, cx } from "~/ui";
import { DASH, moneyText } from "~/components/finance/format-ui";
import { FinanceIcon, STATE_PRESENTATION } from "~/components/finance/icons";
import { forecastText } from "./ui";

const TOTALS = new Set(["T", "NR", "GP"]);
const SUBS = new Set<string>(["discounts_product", "gross_product_sales", "discounts_shipping", "gross_shipping", "batch_cost_adjustments", "return_handling", "profit_from_orders", "period_items"]);
const MEMO = new Set<string>(PNL_MEMO_LINES);
/** Рядок P&L → складник замовлення (обернене COMPONENT_LINE: F cogs, G shipping_cost, H duties_paid, I packaging, J fees, L partner). */
const LINE_COMPONENT: ReadonlyMap<string, Exclude<OrderComponent, "revenue">> = new Map(
  (Object.entries(COMPONENT_LINE) as Array<[Exclude<OrderComponent, "revenue">, string]>).map(([component, line]) => [line, component]),
);

/** Лічильники повноти, з яких PnlTable бере «Немає даних» / ≈ прогноз за складником (CompletenessSummary сторінки). */
export type PnlNoFactCounts = Pick<CompletenessSummary, "missingByComponent" | "forecastByComponent">;

/**
 * Рядок витрати без факту (чиста функція; правило панелі, R9-37): «Разом» = 0,00, а є ≈ прогноз (не 0) або замовлення з
 * «Немає даних» за складником рядка. `orders` — N для «немає факту (N …)» (прогноз + немає даних, як на панелі) або null,
 * коли лічильників немає. Підсумки, підрядки й довідкові рядки — ніколи (прогнозу й складника в них немає).
 */
export function noFactOf(r: ReportPnlRow, completeness?: PnlNoFactCounts | null): { orders: number | null; shipping: boolean } | null {
  if (r.line === "PR" || !r.columns || r.columns.total !== "0.00") return null;
  const component = LINE_COMPONENT.get(r.line);
  const missing = component ? (completeness?.missingByComponent[component] ?? 0) : 0;
  const forecastOrders = component ? (completeness?.forecastByComponent[component] ?? 0) : 0;
  const hasForecast = r.forecast !== null && r.forecast !== undefined && toMinor(r.forecast) !== 0n;
  if (!hasForecast && missing === 0) return null;
  return { orders: completeness ? forecastOrders + missing : null, shipping: component === "shipping_cost" };
}

/** Маркер «немає факту»: значок стану «Немає даних» (як StateBadge на панелі; без хуків — `t` з пропсів) і пояснення. */
function NoFactMarker({ noFact, t }: { noFact: { orders: number | null; shipping: boolean }; t: TFunction }) {
  const p = STATE_PRESENTATION.missing;
  const label = t(financeLabelKeys.state("missing"));
  const note =
    noFact.orders === null || noFact.orders === 0
      ? t("financeDashboard.pnl.noFact")
      : t(noFact.shipping ? "financeDashboard.pnl.noFactShippingCount" : "financeDashboard.pnl.noFactCount", { n: noFact.orders });
  return (
    <span className="ot-state ot-state--sm ot-fa-nofact" data-state="missing" data-nofact="">
      <Badge tone={p.tone} size="sm" title={`${label} · ${note}`}>
        <FinanceIcon name={p.icon} />
        <span className="ot-state__label">{label}</span>
      </Badge>
      <span className="ot-state__detail">{note}</span>
    </span>
  );
}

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
  /** Лічильники повноти сторінки (S5c): «Немає даних» і N у маркері «немає факту»; без них — маркер лише за ≈ прогнозом. */
  completeness?: PnlNoFactCounts | null;
}

function labelOf(line: string, profitLabel: ProfitLabel, t: TFunction): string {
  if (line === "PR") return t(financeLabelKeys.profitLabel(profitLabel));
  return t(financeLabelKeys.pnl(line as PnlMemoLine | PnlSubline));
}

export function PnlTable({ rows, currency, profitLabel, t, locale, compare, lineHref, compact, completeness }: PnlTableProps) {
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
            const noFact = noFactOf(r, completeness);
            return (
              <tr key={r.line} className={cx(kind(r.line))} data-line={r.line}>
                <td>{href ? <Link to={href} preventScrollReset>{labelOf(r.line, profitLabel, t)}</Link> : labelOf(r.line, profitLabel, t)}</td>
                <td>{m(c?.final)}</td>
                <td>{prelimCell(r)}</td>
                <td>{c && c.incomplete !== null ? m(c.incomplete) : DASH}</td>
                <td>{m(c?.period)}</td>
                <td data-col="total">
                  {r.line === "PR" ? profitTotalCell(r) : c && c.total !== null ? m(c.total) : DASH}
                  {noFact ? (
                    <>
                      {" "}
                      <NoFactMarker noFact={noFact} t={t} />
                    </>
                  ) : null}
                </td>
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
        {main.map((r) => {
          const noFact = noFactOf(r, completeness);
          return (
            <li key={r.line} className={cx(TOTALS.has(r.line) || r.line === "PR" ? "is-total" : SUBS.has(r.line) ? "is-sub" : "")} data-line={r.line}>
              <span>{labelOf(r.line, profitLabel, t)}</span>
              <span className="ot-fa-pnl-list__value">{m(r.actual)}</span>
              {noFact ? (
                <span className="ot-fa-pnl-list__forecast">
                  <NoFactMarker noFact={noFact} t={t} />
                </span>
              ) : null}
              {r.forecast !== null && r.forecast !== undefined && (r.line === "PR" || r.forecast !== "0.00") ? (
                <span className="ot-fa-pnl-list__forecast">{r.line === "PR" ? forecastText(r.forecast, currency, locale) : `${t("financeDashboard.pnl.forecastPart")}: ${forecastText(r.forecast, currency, locale)}`}</span>
              ) : null}
            </li>
          );
        })}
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
