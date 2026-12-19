/**
 * Зберігання історії черги й вебхуків (база на Render — 256 МБ): щоденне завдання `commands.purge` видаляє старі
 * завершені завдання (`jobs`, крім `messenger.*` — їх очищує purgeMessenger) і оброблені події Shopify (`webhook_events`).
 *
 * НІКОЛИ не видаляються:
 * - очікувані й виконувані завдання (queued / running);
 * - НАЙНОВІШЕ завдання кожного типу й ключа (type + dedupe_key): з нього сторінки показують «востаннє синхронізовано»,
 *   стан передачі змін замовлення в Shopify (loadShopifyPushState), останній запуск звірок тощо;
 * - найновіша подія кожної теми кожного магазину («Остання подія від Shopify» в «Магазин Shopify»), а також необроблені
 *   й невдалі події (повтор Shopify обробляється заново — dedupe.server.ts).
 * Shopify повторює доставку вебхука щонайбільше кілька годин, тож 30 днів більш ніж досить для дедуплікації.
 */
import { sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";

/** Скільки днів зберігаються завершені завдання черги (крім найновішого на тип і ключ). */
export const JOB_RETENTION_DAYS = 30;
/** Скільки днів зберігаються оброблені події Shopify (крім найновішої на тему й магазин). */
export const WEBHOOK_RETENTION_DAYS = 30;
/** Рядків за один запит видалення (короткі транзакції; перше очищення на робочій базі може бути великим). */
export const RETENTION_BATCH = 5_000;
/** Щонайбільше запитів за один запуск (решта — наступного дня). */
const MAX_BATCHES = 40;
const DAY_MS = 24 * 60 * 60 * 1000;

function rowCount(result: unknown): number {
  const r = result as { rows?: unknown[] } | unknown[];
  return Array.isArray(r) ? r.length : (r.rows?.length ?? 0);
}

/** Видаляє старі завершені завдання (succeeded / failed / dead), лишаючи найновіше кожного типу й ключа. */
export async function purgeFinishedJobs(db: DbOrTx, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - JOB_RETENTION_DAYS * DAY_MS).toISOString();
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const result = await db.execute(sql`
      delete from jobs where id in (
        select id from (
          select id, status, updated_at,
            row_number() over (partition by type, coalesce(dedupe_key, '') order by updated_at desc, id desc) as rn
          from jobs
          where type not like 'messenger.%'
        ) ranked
        where ranked.rn > 1
          and ranked.status in ('succeeded', 'failed', 'dead')
          and ranked.updated_at < ${cutoff}::timestamptz
        limit ${RETENTION_BATCH}
      )
      returning id`);
    const n = rowCount(result);
    total += n;
    if (n < RETENTION_BATCH) break;
  }
  return total;
}

/** Видаляє старі оброблені події Shopify, лишаючи найновішу кожної теми кожного магазину. */
export async function purgeProcessedWebhooks(db: DbOrTx, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - WEBHOOK_RETENTION_DAYS * DAY_MS).toISOString();
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const result = await db.execute(sql`
      delete from webhook_events where id in (
        select id from (
          select id, status, received_at,
            row_number() over (partition by shop, topic order by received_at desc, id desc) as rn
          from webhook_events
        ) ranked
        where ranked.rn > 1
          and ranked.status = 'processed'
          and ranked.received_at < ${cutoff}::timestamptz
        limit ${RETENTION_BATCH}
      )
      returning id`);
    const n = rowCount(result);
    total += n;
    if (n < RETENTION_BATCH) break;
  }
  return total;
}
