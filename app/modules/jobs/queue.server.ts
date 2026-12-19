/**
 * Надійна черга фонових завдань у PostgreSQL (таблиця jobs).
 * - Стан зберігається в БД: після перезапуску сервера завдання продовжуються.
 * - Захоплення завдання: FOR UPDATE SKIP LOCKED (кілька обробників не беруть одне завдання); лише типи, для яких у
 *   процесі є обробник (`types`), — завдання нового типу, яке бачить стара версія під час розгортання, лишається в черзі
 *   (раніше стара версія позначала його dead: job.unknownType); лише поки оренда лідера належить цьому процесу (`lease`,
 *   lease.server.ts) — у тому самому запиті.
 * - «Зависле» running (сервер упав) повертається в роботу: завдання обробника з орендою (`wl-…`) пульсує (locked_at
 *   кожні 10 с, heartbeatJob) — без пульсу ORPHANED_JOB_MS його процес мертвий; інші (стара версія без пульсу) — через
 *   STALE_LOCK_MS після захоплення.
 * - Завершення / невдача змінюють лише завдання, яке досі захоплене цим самим обробником (locked_by): «зомбі» старого
 *   процесу не перезапише стан завдання, яке вже перехопив інший.
 * - Повтори з експоненційною паузою; після maxAttempts — dead (видно на сторінці синхронізації).
 * - dedupeKey: серед завдань у стані queued не буває двох однакових.
 */
import { and, desc, eq, gte, inArray, isNull, like, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { jobs } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { logger } from "~/lib/logger.server";
import { writeAudit } from "~/modules/audit/audit.server";
import { leaseHeldSql } from "./lease.server";

export type JobRow = typeof jobs.$inferSelect;
/** Завдання обробника без пульсу (стара версія, тести з довільним workerId) вважається покинутим через 10 хв. */
export const STALE_LOCK_MS = 10 * 60 * 1000;
/** Префікс id обробника з орендою й пульсом завдань (worker.server.ts). */
export const LEASE_WORKER_PREFIX = "wl-";
/** Пульс виконуваного завдання (locked_at). */
export const JOB_HEARTBEAT_MS = 10_000;
/**
 * Завдання обробника `wl-…` без пульсу стільки часу — його процес мертвий (або без бази): інший обробник його перехоплює.
 * 12 пропущених пульсів; живий процес пульсує й під час зупинки (SIGTERM), доки завдання не завершиться.
 */
export const ORPHANED_JOB_MS = 2 * 60 * 1000;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

export interface EnqueueOptions {
  dedupeKey?: string;
  runAt?: Date;
  maxAttempts?: number;
}

/** Додає завдання. Повертає false, якщо таке саме (dedupeKey) уже чекає в черзі. */
export async function enqueueJob(
  db: DbOrTx,
  type: string,
  payload: Record<string, unknown>,
  opts: EnqueueOptions = {},
): Promise<boolean> {
  const result = await db.execute(sql`
    insert into ${jobs} (type, payload, dedupe_key, run_at, max_attempts)
    values (${type}, ${JSON.stringify(payload)}::jsonb, ${opts.dedupeKey ?? null},
            ${(opts.runAt ?? new Date()).toISOString()}::timestamptz, ${opts.maxAttempts ?? 6})
    on conflict (dedupe_key) where status = 'queued' do nothing
    returning id`);
  return rowsOf(result).length > 0;
}

function rowsOf(result: unknown): Record<string, unknown>[] {
  const r = result as { rows?: Record<string, unknown>[] } | Record<string, unknown>[];
  return Array.isArray(r) ? r : (r.rows ?? []);
}

export interface ClaimOptions {
  /** Лише ці типи (є обробник). Порожній список — нічого. Без поля — будь-який тип (ручні виклики, тести). */
  types?: readonly string[];
  /** Захоплювати лише поки оренда з цією назвою належить workerId (перевірка в тому самому запиті). */
  lease?: string;
}

/** Захоплює наступне готове завдання (або покинуте після збою). */
export async function claimJob(db: DbOrTx, workerId: string, now = new Date(), opts: ClaimOptions = {}): Promise<JobRow | null> {
  if (opts.types && opts.types.length === 0) return null;
  const at = now.toISOString();
  const staleBefore = new Date(now.getTime() - STALE_LOCK_MS).toISOString();
  const orphanBefore = new Date(now.getTime() - ORPHANED_JOB_MS).toISOString();
  const typeFilter = opts.types ? sql`and type in (${sql.join(opts.types.map((t) => sql`${t}`), sql`, `)})` : sql``;
  const leaseFilter = opts.lease ? sql`and ${leaseHeldSql(opts.lease, workerId, now)}` : sql``;
  const result = await db.execute(sql`
    update ${jobs} set status = 'running', locked_at = ${at}::timestamptz, locked_by = ${workerId},
      attempts = attempts + 1, updated_at = ${at}::timestamptz
    where id = (
      select id from ${jobs}
      where ((status = 'queued' and run_at <= ${at}::timestamptz)
          or (status = 'running' and locked_at < ${staleBefore}::timestamptz)
          or (status = 'running' and locked_by like ${`${LEASE_WORKER_PREFIX}%`} and locked_by <> ${workerId}
              and locked_at < ${orphanBefore}::timestamptz))
        ${typeFilter}
        ${leaseFilter}
      order by run_at
      limit 1
      for update skip locked
    )
    returning id`);
  const id = rowsOf(result)[0]?.id as string | undefined;
  if (!id) return null;
  const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
  return row ?? null;
}

/** Завдання досі захоплене тим самим обробником (той самий запис locked_by, що й під час захоплення). */
function stillClaimedBy(job: Pick<JobRow, "id" | "lockedBy">): SQL {
  return and(eq(jobs.id, job.id), eq(jobs.status, "running"), job.lockedBy === null ? isNull(jobs.lockedBy) : eq(jobs.lockedBy, job.lockedBy))!;
}

/** Успіх. false — завдання вже не наше (перехоплене іншим обробником або видалене): нічого не змінено. */
export async function completeJob(db: DbOrTx, job: JobRow): Promise<boolean> {
  const rows = await db
    .update(jobs)
    .set({ status: "succeeded", lockedAt: null, lockedBy: null, lastError: null, updatedAt: new Date() })
    .where(stillClaimedBy(job))
    .returning({ id: jobs.id });
  return rows.length > 0;
}

/** Пульс виконуваного завдання: locked_at = зараз, поки завдання захоплене цим обробником. */
export async function heartbeatJob(db: DbOrTx, job: Pick<JobRow, "id" | "lockedBy">, now = new Date()): Promise<boolean> {
  const rows = await db.update(jobs).set({ lockedAt: now }).where(stillClaimedBy(job)).returning({ id: jobs.id });
  return rows.length > 0;
}

/** Повертає захоплене, але не розпочате завдання в чергу без витрати спроби. */
export async function releaseJob(db: DbOrTx, job: JobRow): Promise<boolean> {
  const rows = await db
    .update(jobs)
    .set({ status: "queued", attempts: sql`greatest(${jobs.attempts} - 1, 0)`, lockedAt: null, lockedBy: null, updatedAt: new Date() })
    .where(stillClaimedBy(job))
    .returning({ id: jobs.id });
  return rows.length > 0;
}

/** Початок last_error невдалої спроби, яку замінило нове завдання з тим самим dedupeKey (failJob → "superseded"). */
export const JOB_SUPERSEDED_ERROR_PREFIX = "superseded: ";

export function backoffMs(attempts: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

/**
 * Невдала спроба. retryable=false або вичерпано спроби → dead.
 * Якщо поки завдання виконувалося, у черзі з'явилося нове з тим самим dedupeKey — це завдання
 * завершується як failed (нове виконає ту саму роботу зі свіжими даними), last_error — з префіксом
 * JOB_SUPERSEDED_ERROR_PREFIX. Так завершуються збої ПЕРІОДИЧНИХ завдань (обробник спершу ставить наступний запуск):
 * детектор INTEGRATION_ERROR рахує їх за префіксом (інакше завдання, що щогодини падає, ніколи не дало б тривоги — аудит
 * стабільності перед запуском); інші failed (повтор «мертвих», відновлення копії, старі невідомі типи) — не збої.
 * "lost" — завдання вже не наше (його перехопив інший обробник): стан не змінено.
 */
export async function failJob(
  db: DbOrTx,
  job: JobRow,
  error: string,
  retryable: boolean,
  now = new Date(),
): Promise<"retry" | "dead" | "superseded" | "lost"> {
  const message = error.slice(0, 500);
  const mine = stillClaimedBy(job);
  if (!retryable || job.attempts >= job.maxAttempts) {
    const rows = await db
      .update(jobs)
      .set({ status: "dead", lastError: message, lockedAt: null, lockedBy: null, updatedAt: now })
      .where(mine)
      .returning({ id: jobs.id });
    return rows.length > 0 ? "dead" : "lost";
  }
  if (job.dedupeKey) {
    const [dup] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.dedupeKey, job.dedupeKey), eq(jobs.status, "queued")))
      .limit(1);
    if (dup) {
      const rows = await db
        .update(jobs)
        .set({ status: "failed", lastError: `${JOB_SUPERSEDED_ERROR_PREFIX}${message}`.slice(0, 500), lockedAt: null, lockedBy: null, updatedAt: now })
        .where(mine)
        .returning({ id: jobs.id });
      return rows.length > 0 ? "superseded" : "lost";
    }
  }
  const rows = await db
    .update(jobs)
    .set({
      status: "queued",
      lastError: message,
      lockedAt: null,
      lockedBy: null,
      runAt: new Date(now.getTime() + backoffMs(job.attempts)),
      updatedAt: now,
    })
    .where(mine)
    .returning({ id: jobs.id });
  return rows.length > 0 ? "retry" : "lost";
}

/** Повторити «мертві» завдання (кнопка на сторінці синхронізації). */
export async function retryDeadJobs(db: DbOrTx): Promise<number> {
  const dead = await db.select().from(jobs).where(eq(jobs.status, "dead"));
  let n = 0;
  for (const job of dead) {
    const ok = await enqueueJob(db, job.type, job.payload as Record<string, unknown>, {
      dedupeKey: job.dedupeKey ?? undefined,
      maxAttempts: job.maxAttempts,
    });
    await db.update(jobs).set({ status: "failed", updatedAt: new Date() }).where(eq(jobs.id, job.id));
    if (ok) n++;
  }
  return n;
}

/**
 * Текст jobs.last_error, з яким обробник без обробника цього типу позначав завдання dead (DomainError("job.unknownType")
 * → jobErrorMessage; до етапу 6 — e.message, те саме). Так робила версія до оренди (у робочому середовищі — 818500a)
 * з типами, доданими пізніше.
 */
export const UNKNOWN_TYPE_ERROR = "job.unknownType";
/** Старіші «мертві» завдання невідомого типу не відроджуються автоматично (застаріла дія — рішення власника). */
export const REVIVE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * Лідер відроджує одразу після взяття оренди й далі з цим інтервалом: стара версія без оренди (перше розгортання) може
 * ще кілька десятків секунд брати завдання вже після того, як новий лідер почав роботу.
 */
export const REVIVE_EVERY_MS = 5 * 60 * 1000;
const REVIVE_BATCH = 200;

export interface ReviveResult {
  /** Повернуто в чергу (спроби з нуля). */
  revived: number;
  /** У черзі вже є завдання з тим самим dedupeKey — це позначено failed (роботу виконає те). */
  superseded: number;
  types: string[];
}

function isUniqueViolation(e: unknown): boolean {
  const code = (e as { code?: unknown }).code ?? (e as { cause?: { code?: unknown } }).cause?.code;
  return code === "23505";
}

/**
 * Відродження завдань, які стара версія позначила dead лише через невідомий їй тип (UNKNOWN_TYPE_ERROR), а цей процес
 * має для них обробник: status queued, спроби з нуля, last_error очищено; один рядок audit_log на прохід (кількість і
 * типи, без корисного навантаження). Кожне завдання — щонайбільше один раз: відроджене вже не має цієї помилки, а цей
 * обробник бере лише відомі типи (dead через невідомий тип більше не стається). Лише завдання, що загинули за останні
 * REVIVE_MAX_AGE_MS. Окремі запити (не транзакція): конфлікт dedupeKey одного завдання не відкочує інших.
 */
export async function reviveUnknownTypeJobs(
  db: DbOrTx,
  knownTypes: readonly string[],
  opts: { now?: Date; maxAgeMs?: number } = {},
): Promise<ReviveResult> {
  const result: ReviveResult = { revived: 0, superseded: 0, types: [] };
  if (knownTypes.length === 0) return result;
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - (opts.maxAgeMs ?? REVIVE_MAX_AGE_MS));
  const candidates = await db
    .select({ id: jobs.id, type: jobs.type, dedupeKey: jobs.dedupeKey })
    .from(jobs)
    .where(
      and(
        eq(jobs.status, "dead"),
        like(jobs.lastError, `${UNKNOWN_TYPE_ERROR}%`),
        inArray(jobs.type, [...knownTypes]),
        gte(jobs.updatedAt, since),
      ),
    )
    .orderBy(desc(jobs.updatedAt))
    .limit(REVIVE_BATCH);
  if (candidates.length === 0) return result;
  const types = new Set<string>();
  const supersede = async (id: string) => {
    const rows = await db
      .update(jobs)
      .set({ status: "failed", updatedAt: now })
      .where(and(eq(jobs.id, id), eq(jobs.status, "dead")))
      .returning({ id: jobs.id });
    return rows.length > 0;
  };
  for (const c of candidates) {
    if (c.dedupeKey) {
      const [queued] = await db
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(eq(jobs.dedupeKey, c.dedupeKey), eq(jobs.status, "queued")))
        .limit(1);
      if (queued) {
        if (await supersede(c.id)) {
          result.superseded++;
          types.add(c.type);
        }
        continue;
      }
    }
    try {
      const rows = await db
        .update(jobs)
        .set({ status: "queued", attempts: 0, runAt: now, lastError: null, lockedAt: null, lockedBy: null, updatedAt: now })
        .where(and(eq(jobs.id, c.id), eq(jobs.status, "dead")))
        .returning({ id: jobs.id });
      if (rows.length > 0) {
        result.revived++;
        types.add(c.type);
      }
    } catch (e) {
      // Між перевіркою й оновленням у черзі з'явилося завдання з тим самим dedupeKey.
      if (!isUniqueViolation(e)) throw e;
      if (await supersede(c.id)) {
        result.superseded++;
        types.add(c.type);
      }
    }
  }
  result.types = [...types].sort();
  if (result.revived + result.superseded > 0) {
    await writeAudit(db, SYSTEM_ACTOR, "jobs.unknown_type_revived", { type: "jobs" }, {
      revived: result.revived,
      superseded: result.superseded,
      types: result.types,
    });
    logger.info("job.unknown_type_revived", { revived: result.revived, superseded: result.superseded, types: result.types.join(",") });
  }
  return result;
}

export async function jobStats(db: DbOrTx) {
  const rows = await db
    .select({ status: jobs.status, count: sql<number>`count(*)::int` })
    .from(jobs)
    .groupBy(jobs.status);
  const stats = { queued: 0, running: 0, succeeded: 0, failed: 0, dead: 0 };
  for (const r of rows) stats[r.status] = Number(r.count);
  const problems = await db
    .select({ id: jobs.id, type: jobs.type, status: jobs.status, attempts: jobs.attempts, lastError: jobs.lastError, updatedAt: jobs.updatedAt })
    .from(jobs)
    .where(inArray(jobs.status, ["dead", "queued"]))
    .orderBy(desc(jobs.updatedAt))
    .limit(20);
  return { stats, problems: problems.filter((p) => p.status === "dead" || p.lastError) };
}
