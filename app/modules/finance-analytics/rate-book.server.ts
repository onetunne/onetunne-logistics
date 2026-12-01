/**
 * Етап 6, WP8: курси для агрегатів аналітики (docs/stage6-design.md §5.4, §5.5, F3). Курс КОЖНОЇ пари (валюта, дата курсу
 * запису `fx_on`) вибирає ЄДИНЕ джерело — rateFor (createRateResolver, rate-for.server.ts); SQL-запити агрегатора
 * отримують уже вибрані курси (P × 10^10) як JSON і лише рахують кожен запис виразом sqlConvertMinor (той самий, що
 * convertMinor у TS; інваріант I6) — одне округлення на запис, потім сума. Немає курсу → NULL (запис не входить у суму,
 * перелічується окремо «Без курсу»), ніколи 0. Використані рядки fx_rates — rates_used знімків (§13.1).
 * Сервіс власника: requireFinance("view") першим рядком.
 */
import { sql, type SQL } from "drizzle-orm";
import { assertSupportedCurrency, convertMinor } from "~/lib/decimal";
import { requireFinance } from "~/modules/finance/core/access.server";
import { ratesUsedFrom, type RateUsed } from "~/modules/finance/core/snapshots.server";
import { UAH_SCALED_RATE } from "~/modules/fx/convert";
import { createRateResolver, rateWindowOf, type RateFound } from "~/modules/fx/rate-for.server";
import { sqlConvertMinor } from "~/modules/fx/sql";
import type { ServiceContext } from "~/server/types";

export type AnalyticsCtx = Pick<ServiceContext, "db" | "actor" | "mode" | "now">;

export interface RatePair {
  currency: string;
  date: string;
}

export interface RateBook {
  target: string;
  dY: 0 | 2;
  /** P (× 10^10) валюти на дату або null («немає курсу»). */
  scaled(currency: string, date: string): bigint | null;
  /** Скільки пар (валюта або валюта звітності на дату) взято із запасного курсу (до N днів назад). */
  fallbackPairs: number;
  used: RateFound[];
  /** JSON для SQL: [{c, d, px, py}] — лише пари з валютою ≠ валюті звітності. */
  json: string;
}

const key = (c: string, d: string) => `${c}|${d}`;

/** Курси пар (валюта, fx_on) для валюти звітності — одним запитом до fx_rates. */
export async function buildRateBook(ctx: AnalyticsCtx, target: string, pairs: readonly RatePair[]): Promise<RateBook> {
  requireFinance(ctx, "view");
  const dY = assertSupportedCurrency(target);
  const uniq = new Map<string, RatePair>();
  for (const p of pairs) uniq.set(key(p.currency.trim(), p.date), { currency: p.currency.trim(), date: p.date });
  const list = [...uniq.values()];
  const window = rateWindowOf(
    list.map((p) => ({ currency: p.currency, fxOn: p.date })),
    [target],
  );
  const resolver = window ? await createRateResolver(ctx.db, window, { mode: ctx.mode }) : null;
  const cache = new Map<string, bigint | null>();
  let fallbackPairs = 0;
  const scaled = (currency: string, date: string): bigint | null => {
    if (currency === "UAH") return UAH_SCALED_RATE;
    const k = key(currency, date);
    if (cache.has(k)) return cache.get(k)!;
    if (!resolver) throw new RangeError(`rate book: no pairs loaded for ${k}`);
    const r = resolver.rateFor(currency, date);
    const v = r.ok ? r.scaled : null;
    if (r.ok && r.fallback) fallbackPairs += 1;
    cache.set(k, v);
    return v;
  };
  const rows: Array<{ c: string; d: string; px: string | null; py: string | null }> = [];
  for (const p of list) {
    if (p.currency === target) continue;
    const px = scaled(p.currency, p.date);
    const py = scaled(target, p.date);
    rows.push({ c: p.currency, d: p.date, px: px === null ? null : px.toString(), py: py === null ? null : py.toString() });
  }
  return {
    target,
    dY,
    scaled,
    get fallbackPairs() {
      return fallbackPairs;
    },
    used: resolver ? resolver.used() : [],
    json: JSON.stringify(rows),
  };
}

/** Сума в сотих валюти запису → соті валюти звітності (або null без курсу). */
export function convertWithBook(book: RateBook, minor: bigint, currency: string, date: string): bigint | null {
  const c = currency.trim();
  if (c === book.target) return minor;
  const px = book.scaled(c, date);
  const py = book.scaled(book.target, date);
  if (px === null || py === null) return null;
  return convertMinor(minor, px, py, book.dY);
}

/** Рядки rates_used (id, джерело, дата, версія, курс) використаних курсів. */
export function bookRatesUsed(book: RateBook): RateUsed[] {
  return ratesUsedFrom(book.used);
}

/**
 * SQL: таблиця курсів книги (`<alias>(c, d, px, py)`) для LEFT JOIN за (валюта, fx_on) і вираз сконвертованої суми в
 * СОТИХ валюти звітності (numeric): та сама валюта — round(amount × 100); інакше sqlConvertMinor; без курсу — NULL.
 */
export function sqlRatesTable(book: RateBook, alias: string): SQL {
  return sql`jsonb_to_recordset(${book.json}::jsonb) as ${sql.raw(alias)}(c text, d date, px numeric, py numeric)`;
}

export function sqlConvertedCents(book: RateBook, amount: SQL, currency: SQL, alias: string): SQL {
  const a = sql`round((${amount})::numeric * 100)`;
  const conv = sqlConvertMinor(a, sql.raw(`${alias}.px`), sql.raw(`${alias}.py`), book.dY);
  return sql`(case when trim((${currency})::text) = ${book.target} then ${a} else ${conv} end)`;
}
