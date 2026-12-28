/**
 * Офіційний курс для розрахунку доставки: якщо власник не вніс свій курс валюти (checkoutRates.fxRates), береться курс
 * із «Фінанси → Курси» за правилом rateFor (ручний на дату → НБУ → запасний ≤ fx.fallbackDays). Немає курсу — валюти в
 * переліку немає (розрахунок, як і раніше, відповідає no_fx_rate): курс НІКОЛИ не вигадується. Збережені налаштування не
 * змінюються. Лише робочий режим (у демо курси вигадані).
 */
import { and, eq, gte, lte, ne } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { fxRates } from "~/db/schema";
import { addDays, businessDate } from "~/lib/periods";
import { FX_QUOTE_CURRENCY } from "~/domain/finance";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { createRateResolver } from "~/modules/fx/rate-for.server";
import type { AllSettings } from "~/modules/settings/schema";

export interface OfficialRateRow {
  currency: string;
  /** Одиниць базової валюти за 1 одиницю, до 6 знаків. */
  rate: string;
  /** Дата використаного курсу. */
  rateDate: string;
}

const SCALE = 1_000_000n;

function toDecimal6(v: bigint): string {
  const frac = (v % SCALE).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${v / SCALE}.${frac}` : String(v / SCALE);
}

/** Курси «base за 1 одиницю» для всіх валют, що мають придатний курс на дату (крім `skip` і самої base). */
export async function loadOfficialRates(db: DbOrTx, input: { base: string; date: string; skip?: ReadonlySet<string> }): Promise<OfficialRateRow[]> {
  const { fx } = await loadFinanceSettings(db);
  const found = await db
    .selectDistinct({ currency: fxRates.currency })
    .from(fxRates)
    .where(and(ne(fxRates.source, "demo"), eq(fxRates.isCurrent, true), gte(fxRates.effectiveDate, addDays(input.date, -fx.fallbackDays)), lte(fxRates.effectiveDate, input.date)));
  const currencies = [...new Set([...found.map((r) => r.currency.trim()), FX_QUOTE_CURRENCY])].sort();
  if (currencies.length === 1) return [];
  const resolver = await createRateResolver(db, { currencies: [...currencies, input.base], from: input.date, to: input.date }, { mode: "production", fallbackDays: fx.fallbackDays });
  const base = resolver.scaled(input.base, input.date);
  if (base === null) return [];
  const out: OfficialRateRow[] = [];
  for (const currency of currencies) {
    if (currency === input.base || input.skip?.has(currency)) continue;
    const r = resolver.rateFor(currency, input.date);
    if (!r.ok) continue;
    const v = (r.scaled * SCALE * 2n + base) / (base * 2n);
    if (v > 0n) out.push({ currency, rate: toDecimal6(v), rateDate: r.rateDate });
  }
  return out;
}

/** Налаштування, у яких відсутні курси Checkout доповнено офіційними (курси власника — без змін і першими). */
export async function withOfficialCheckoutRates(db: DbOrTx, settings: AllSettings, now: Date): Promise<AllSettings> {
  const manual = settings.checkoutRates.fxRates;
  const official = await loadOfficialRates(db, {
    base: settings.novaPost.tariffCurrency,
    date: businessDate(now),
    skip: new Set(manual.map((r) => r.currency.toUpperCase())),
  });
  if (official.length === 0) return settings;
  return { ...settings, checkoutRates: { ...settings.checkoutRates, fxRates: [...manual, ...official.map(({ currency, rate }) => ({ currency, rate }))] } };
}
