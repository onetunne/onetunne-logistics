/**
 * Самовідновлення історії курсів НБУ: дні без курсу від першої потрібної дати до сьогодні → завдання
 * `finance.fx_backfill` (одна валюта, вікно ≤ 1 року). ВНУТРІШНІЙ модуль (INTERNAL_ONLY_MODULES): актора не перевіряє,
 * грошей не повертає. Потрібні валюти — валюти показу, записів журналу й замовлень; лише ті, які НБУ публікує (є рядок
 * за останні 7 днів), — тож до першого успішного отримання нічого не ставиться.
 */
import { and, eq, gte, sql } from "drizzle-orm";
import type { Db, DbOrTx } from "~/db/client.server";
import { jobs } from "~/db/schema";
import { addDays, businessDate } from "~/lib/periods";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { FINANCE_JOB, financeJobDedupe } from "~/modules/finance/jobs";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { NBU_BACKFILL_SPACING_MS } from "./nbu-fetch.server";
import { NBU_BACKFILL_MAX_YEARS, NBU_BACKFILL_WINDOW_DAYS, splitWindows } from "./nbu-parse";

export interface NbuGap {
  currency: string;
  from: string;
  to: string;
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  const r = result as { rows?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
  return Array.isArray(r) ? r : (r.rows ?? []);
}

export async function findNbuGaps(db: DbOrTx, today: string): Promise<NbuGap[]> {
  const { displayCurrencies } = await loadFinanceSettings(db);
  const floor = addDays(today, -365 * NBU_BACKFILL_MAX_YEARS);
  const [start] = rowsOf(
    await db.execute(sql`select greatest(least(
        (select min(fx_on) from finance_entries),
        (select min((placed_at at time zone 'Europe/Kyiv')::date) from orders)
      ), ${floor}::date)::text as d`),
  );
  const from = typeof start?.d === "string" ? start.d : null;
  if (!from || from > today) return [];
  const shown = sql.join(displayCurrencies.map((c) => sql`(${c})`), sql`, `);
  const rows = rowsOf(
    await db.execute(sql`
      with needed as (
        select c.currency from (values ${shown}) as c(currency)
        union select distinct currency::text from finance_entries
        union select distinct currency::text from orders
      ), published as (
        select distinct currency::text as currency from fx_rates where source = 'nbu' and effective_date >= ${addDays(today, -7)}::date
      )
      select n.currency, min(d.day)::date::text as "from", max(d.day)::date::text as "to"
      from needed n
      join published p on p.currency = n.currency
      cross join generate_series(${from}::date, ${today}::date, interval '1 day') as d(day)
      left join fx_rates r on r.source = 'nbu' and r.quote_currency = 'UAH' and r.currency = n.currency and r.effective_date = d.day::date
      where r.id is null
      group by n.currency
      order by n.currency`),
  );
  return rows.map((r) => ({ currency: String(r.currency).trim(), from: String(r.from), to: String(r.to) }));
}

/**
 * Те саме вікно, яке вже завантажували успішно, а днів усе одно немає (НБУ не має таких дат), — не частіше разу на тиждень.
 * Не довше: завантаження, виконане з вимкненим НБУ, теж завершується успішно, хоча нічого не запитувало.
 */
export const NBU_GAP_REPEAT_MS = 7 * 24 * 60 * 60 * 1000;

async function askedRecently(db: DbOrTx, dedupeKey: string, now: Date): Promise<boolean> {
  const rows = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.type, FINANCE_JOB.fxBackfill),
        eq(jobs.dedupeKey, dedupeKey),
        eq(jobs.status, "succeeded"),
        gte(jobs.updatedAt, new Date(now.getTime() - NBU_GAP_REPEAT_MS)),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Ставить завантаження відсутніх днів. Повертає кількість нових завдань (повтор — 0 завдяки dedupe). */
export async function enqueueNbuGaps(db: Db, now: Date = new Date()): Promise<number> {
  let queued = 0;
  for (const gap of await findNbuGaps(db, businessDate(now))) {
    for (const w of splitWindows(gap.from, gap.to, NBU_BACKFILL_WINDOW_DAYS)) {
      const dedupeKey = financeJobDedupe.fxBackfill(gap.currency, w.from, w.to);
      if (await askedRecently(db, dedupeKey, now)) continue;
      const payload = { currency: gap.currency, from: w.from, to: w.to };
      const runAt = new Date(now.getTime() + queued * NBU_BACKFILL_SPACING_MS);
      if (await enqueueJob(db, FINANCE_JOB.fxBackfill, payload, { dedupeKey, maxAttempts: 4, runAt })) queued += 1;
    }
  }
  return queued;
}
