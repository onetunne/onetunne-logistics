/**
 * Оренда «лідера» фонових завдань (таблиця app_leases, міграція 0017): серед кількох екземплярів сервера завдання бере
 * і ланцюжки планує щонайбільше ОДИН процес.
 *
 * Навіщо: розгортання Render без простою — новий екземпляр стартує, поки старий ще працює; трафік перемикається, коли
 * новий здоровий, SIGTERM старому — через 60 с, SIGKILL — ще через ≤ 30 с (render.com/docs/deploys, «Zero-downtime
 * deploys»). Без оренди два обробники черги працювали б з однією базою одночасно.
 *
 * Правила:
 * - holder — випадковий id процесу `wl-<uuid>` (без секретів); TTL — 30 с, подовження — кожні 10 с (worker.server.ts);
 * - взяти можна: рядка немає, рядок чисто звільнено (holder = `released:<id>`), оренда прострочена або вже своя;
 *   паузу після старту процесу вирішує leadershipDecision (нижче);
 * - звільнення при зупинці (SIGTERM → server.mjs → globalThis.__otShutdown) позначає рядок `released:` — наступний
 *   екземпляр бере оренду одразу;
 * - час — годинник застосунку (як у черзі: run_at, locked_at); захоплення завдання перевіряє оренду в ТОМУ САМОМУ
 *   запиті (leaseHeldSql у claimJob): процес, що втратив оренду, не візьме жодного завдання, навіть якщо ще не помітив
 *   втрату.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { appLeases } from "~/db/schema";

/** Назва оренди обробника фонових завдань. */
export const JOB_WORKER_LEASE = "job-worker";
/** Скільки діє оренда без подовження. */
export const LEASE_TTL_MS = 30_000;
/** Як часто лідер подовжує оренду (і під час довгого завдання — окремим таймером). */
export const LEASE_RENEW_MS = 10_000;
/**
 * Запас до кінця оренди: якщо подовження не вдаються (база недоступна), лідер перестає брати завдання за 5 с до того,
 * як оренду зможе взяти інший екземпляр (розбіжність годинників, тривалість запиту захоплення).
 */
export const LEASE_CLAIM_MARGIN_MS = 5_000;
/**
 * Пауза після старту процесу, якщо попередній власник НЕ звільнив оренду (збій, SIGKILL, «засинання» без SIGTERM):
 * він міг ще завершувати роботу. Відлік — від старту процесу; оренда також має спливти.
 */
export const UNRELEASED_LEASE_GRACE_MS = 90_000;
/**
 * Пауза після старту процесу, якщо рядка оренди немає: перше розгортання з орендою — попередня версія (у робочому
 * середовищі — 818500a) оренди не знає й бере завдання, доки її не зупинить Render: 60 с після перемикання трафіку на
 * новий екземпляр + до 30 с до SIGKILL, а сам новий екземпляр стає здоровим не миттєво. 180 с покривають запуск
 * нового екземпляра до ≈ 90 с.
 */
export const MISSING_LEASE_GRACE_MS = 180_000;
/** Позначка чистого звільнення: holder = "released:<id попереднього власника>". */
export const RELEASED_PREFIX = "released:";

export type LeaseRow = typeof appLeases.$inferSelect;

export function isReleasedHolder(holder: string): boolean {
  return holder.startsWith(RELEASED_PREFIX);
}

export async function readLease(db: DbOrTx, name: string): Promise<LeaseRow | null> {
  const [row] = await db.select().from(appLeases).where(eq(appLeases.name, name));
  return row ?? null;
}

const ts = (d: Date): SQL => sql`${d.toISOString()}::timestamptz`;

/**
 * Бере оренду (або подовжує свою): вільну (рядка немає), чисто звільнену, прострочену або вже свою. Рішення «чи можна
 * вже брати» (пауза після старту) — leadershipDecision; тут лише атомарна умова: два екземпляри, що одночасно бачать
 * вільну оренду, не візьмуть її обидва (ON CONFLICT … WHERE перевіряє останню версію рядка). null — оренда чужа.
 */
export async function acquireLease(db: DbOrTx, name: string, holder: string, now: Date, ttlMs = LEASE_TTL_MS): Promise<LeaseRow | null> {
  const expiresAt = new Date(now.getTime() + ttlMs);
  const [row] = await db
    .insert(appLeases)
    .values({ name, holder, acquiredAt: now, renewedAt: now, expiresAt })
    .onConflictDoUpdate({
      target: appLeases.name,
      set: {
        holder,
        acquiredAt: sql`case when ${appLeases.holder} = ${holder} then ${appLeases.acquiredAt} else ${ts(now)} end`,
        renewedAt: now,
        expiresAt,
      },
      setWhere: sql`${appLeases.holder} = ${holder} or ${appLeases.holder} like ${`${RELEASED_PREFIX}%`} or ${appLeases.expiresAt} <= ${ts(now)}`,
    })
    .returning();
  return row ?? null;
}

/** Подовжує лише СВОЮ оренду. null — оренду взяв інший (або її звільнено): лідерство втрачено. */
export async function renewLease(db: DbOrTx, name: string, holder: string, now: Date, ttlMs = LEASE_TTL_MS): Promise<LeaseRow | null> {
  const [row] = await db
    .update(appLeases)
    .set({ renewedAt: now, expiresAt: new Date(now.getTime() + ttlMs) })
    .where(and(eq(appLeases.name, name), eq(appLeases.holder, holder)))
    .returning();
  return row ?? null;
}

/** Чисте звільнення (зупинка процесу): holder → `released:<id>`, оренда спливає зараз. false — оренда вже не наша. */
export async function releaseLease(db: DbOrTx, name: string, holder: string, now: Date): Promise<boolean> {
  const rows = await db
    .update(appLeases)
    .set({ holder: `${RELEASED_PREFIX}${holder}`, renewedAt: now, expiresAt: now })
    .where(and(eq(appLeases.name, name), eq(appLeases.holder, holder)))
    .returning({ name: appLeases.name });
  return rows.length > 0;
}

/** Умова SQL «оренда `name` зараз належить `holder`» — для запиту захоплення завдання (той самий знімок даних). */
export function leaseHeldSql(name: string, holder: string, now: Date): SQL {
  return sql`exists (select 1 from ${appLeases} where ${appLeases.name} = ${name} and ${appLeases.holder} = ${holder} and ${appLeases.expiresAt} > ${ts(now)})`;
}

/** Чому оренду брати рано / звідки її взято (журнал, тести). */
export type LeadershipDecision =
  | { eligible: true; previous: "missing" | "released" | "expired" | "self" }
  | { eligible: false; reason: "grace_missing" | "grace_unreleased" | "held"; retryAtMs: number };

export interface LeadershipInput {
  holder: string;
  nowMs: number;
  /** Старт цього процесу (мс). */
  startedAtMs: number;
  /** Пауза, якщо попередній власник не звільнив оренду (UNRELEASED_LEASE_GRACE_MS). */
  graceMs: number;
  /** Пауза, якщо рядка оренди немає (MISSING_LEASE_GRACE_MS). */
  missingGraceMs: number;
}

/**
 * Чи можна вже брати оренду:
 * - рядка немає → лише після missingGraceMs від старту процесу (попередня версія могла не знати оренди);
 * - своя або чисто звільнена → одразу;
 * - чужа й ще діє → ні (до expires_at);
 * - чужа прострочена без звільнення → після graceMs від старту процесу.
 */
export function leadershipDecision(row: Pick<LeaseRow, "holder" | "expiresAt"> | null, input: LeadershipInput): LeadershipDecision {
  if (!row) {
    const at = input.startedAtMs + input.missingGraceMs;
    return input.nowMs >= at ? { eligible: true, previous: "missing" } : { eligible: false, reason: "grace_missing", retryAtMs: at };
  }
  if (row.holder === input.holder) return { eligible: true, previous: "self" };
  if (isReleasedHolder(row.holder)) return { eligible: true, previous: "released" };
  const expiresMs = row.expiresAt.getTime();
  if (expiresMs > input.nowMs) return { eligible: false, reason: "held", retryAtMs: expiresMs };
  const at = input.startedAtMs + input.graceMs;
  return input.nowMs >= at ? { eligible: true, previous: "expired" } : { eligible: false, reason: "grace_unreleased", retryAtMs: at };
}
