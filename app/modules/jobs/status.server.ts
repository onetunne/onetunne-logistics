/**
 * Стан фонової роботи робочого середовища — одне джерело для картки власника («Синхронізація Shopify»), «Готовності до
 * запуску» й публічного /healthz: чи працює обробник, коли кожен вид завдань востаннє виконався чи не вдався, які
 * ланцюжки за розкладом (recurring.ts) загублено або запізнюються. Лише читання, 5 коротких запитів.
 *
 * Чи працює обробник, видно з рядка оренди, а не з пам'яті процесу: під час розгортання на запит відповідає один
 * екземпляр сервера, а завдання може виконувати інший.
 */
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { financeState, jobs, shipments } from "~/db/schema";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { getSettings } from "~/modules/settings/settings.server";
import { isReleasedHolder, JOB_WORKER_LEASE, readLease } from "./lease.server";
import { JOB_SUPERSEDED_ERROR_PREFIX } from "./queue.server";
import { RECURRING_CHAINS, type RecurringCondition } from "./recurring";

/** Завдання, час якого минув понад стільки тому, — запізнюється (обробник бере готові кожні 3 с). */
export const JOB_OVERDUE_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface JobCounters {
  queued: number;
  running: number;
  /** У черзі після невдалої спроби. */
  retrying: number;
  overdue: number;
  /** Не виконано (усі спроби) / збої ланцюжків за останню добу. */
  dead24h: number;
  failed24h: number;
}

export interface JobTypeStatus extends JobCounters {
  type: string;
  lastOkAt: string | null;
  /** Остання невдала спроба — і тоді, коли завдання ще чекає повтору. */
  lastFailAt: string | null;
  nextRunAt: string | null;
}

/**
 * Стан ланцюжка: ok — працює; running — виконується; waiting — заплановано, ще не виконувався; failing — остання спроба
 * не вдалася (буде повтор); late — запізнюється; missing — наступного запуску немає (лідер відновить за ≤ 30 хв);
 * off — вимкнено в налаштуваннях; idle — роботи немає (накладних застосунку ще немає). off та idle — не збій.
 */
export type ChainState = "ok" | "running" | "waiting" | "failing" | "late" | "missing" | "off" | "idle";

export interface ChainStatus {
  type: string;
  state: ChainState;
  lastOkAt: string | null;
  lastFailAt: string | null;
  nextRunAt: string | null;
  missing: boolean;
  late: boolean;
}

/** Стани ланцюжка, які потребують уваги власника. */
const TROUBLED: ReadonlySet<ChainState> = new Set<ChainState>(["failing", "late", "missing"]);
export const isChainTroubled = (chain: Pick<ChainStatus, "state">): boolean => TROUBLED.has(chain.state);

export interface WorkerStatus {
  /** running — оренду тримає живий обробник; stopped — звільнено або прострочено; never — ще не запускався. */
  worker: "running" | "stopped" | "never";
  /** Останній знак життя обробника (подовження оренди кожні 10 с). */
  renewedAt: string | null;
  renewedSecondsAgo: number | null;
  /** Усі види завдань, які є в черзі чи історії (без текстів помилок). */
  types: JobTypeStatus[];
  /** Очікувані ланцюжки за розкладом у порядку recurring.ts. */
  chains: ChainStatus[];
  totals: JobCounters;
  /** Автоматичні курси НБУ: at — остання СПРОБА, тож показувати лише разом зі status (ok | empty | error:<код>). */
  fxRates: { enabled: boolean; status: string | null; at: string | null };
}

const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

async function loadJobTypes(db: DbOrTx, now: Date): Promise<JobTypeStatus[]> {
  const at = (ms: number) => sql`${new Date(now.getTime() - ms).toISOString()}::timestamptz`;
  // Збій ланцюжка — failed із префіксом; інші failed (замінені новішим, повтор власника) — не збої.
  const failed = sql`(status = 'failed' and starts_with(last_error, ${JOB_SUPERSEDED_ERROR_PREFIX}))`;
  const result = (await db.execute(sql`
    select type,
      max(updated_at) filter (where status = 'succeeded') as ok_at,
      max(updated_at) filter (where status = 'dead' or ${failed} or (status = 'queued' and last_error is not null)) as fail_at,
      min(run_at) filter (where status = 'queued') as next_at,
      count(*) filter (where status = 'queued')::int as queued,
      count(*) filter (where status = 'running')::int as running,
      count(*) filter (where status = 'queued' and last_error is not null)::int as retrying,
      count(*) filter (where status = 'queued' and run_at < ${at(JOB_OVERDUE_MS)})::int as overdue,
      count(*) filter (where status = 'dead' and updated_at >= ${at(DAY_MS)})::int as dead24,
      count(*) filter (where ${failed} and updated_at >= ${at(DAY_MS)})::int as failed24
    from jobs group by type order by type`)) as unknown as { rows?: Record<string, unknown>[] } | Record<string, unknown>[];
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  return rows.map((r) => ({
    type: String(r.type),
    lastOkAt: iso(r.ok_at),
    lastFailAt: iso(r.fail_at),
    nextRunAt: iso(r.next_at),
    queued: Number(r.queued),
    running: Number(r.running),
    retrying: Number(r.retrying),
    overdue: Number(r.overdue),
    dead24h: Number(r.dead24),
    failed24h: Number(r.failed24),
  }));
}

/** on — ланцюжок має працювати; off / idle — збоєм не вважається; done — одноразове вже зроблено (не показується). */
type Need = "on" | "off" | "idle" | "done";

function chainState(need: Need, t: JobTypeStatus | undefined): ChainState {
  if (need === "off" || need === "idle") return need;
  if (!t || (t.queued === 0 && t.running === 0)) return "missing";
  if (t.running > 0) return "running";
  if (t.overdue > 0) return "late";
  if (t.lastFailAt && (!t.lastOkAt || t.lastFailAt > t.lastOkAt)) return "failing";
  return t.lastOkAt ? "ok" : "waiting";
}

function sumCounters(types: readonly JobTypeStatus[]): JobCounters {
  const totals: JobCounters = { queued: 0, running: 0, retrying: 0, overdue: 0, dead24h: 0, failed24h: 0 };
  for (const t of types) for (const k of Object.keys(totals) as Array<keyof JobCounters>) totals[k] += t[k];
  return totals;
}

export async function loadWorkerStatus(db: DbOrTx, now: Date): Promise<WorkerStatus> {
  const lease = await readLease(db, JOB_WORKER_LEASE);
  const types = await loadJobTypes(db, now);
  const settings = await getSettings(db);
  const [state] = await db
    .select({ backfilledAt: financeState.backfilledAt, fxAt: financeState.fxFetchedAt, fxStatus: financeState.fxFetchStatus })
    .from(financeState)
    .where(eq(financeState.storeId, DEFAULT_STORE_ID));
  const [ownWaybill] = await db
    .select({ id: shipments.id })
    .from(shipments)
    .where(and(eq(shipments.status, "created"), isNotNull(shipments.waybillNumber)))
    .limit(1);

  const { fx, reports } = settings.finance;
  const fxEnabled = fx.nbuEnabled && fx.autoFetch;
  const needs: Record<RecurringCondition, Need> = {
    tracking: !settings.tracking.enabled ? "off" : ownWaybill ? "on" : "idle",
    stockPush: settings.warehouse.shopifyPush === "deltas" ? "on" : "off",
    fxRates: fxEnabled ? "on" : "off",
    reports: reports.scheduledSnapshots ? "on" : "off",
    financeBackfill: state?.backfilledAt ? "done" : "on",
  };

  const chains: ChainStatus[] = [];
  for (const { type, when } of RECURRING_CHAINS) {
    const need = when ? needs[when] : "on";
    if (need === "done") continue;
    const t = types.find((x) => x.type === type);
    const state = chainState(need, t);
    chains.push({
      type,
      state,
      lastOkAt: t?.lastOkAt ?? null,
      lastFailAt: t?.lastFailAt ?? null,
      nextRunAt: t?.nextRunAt ?? null,
      missing: state === "missing",
      late: state === "late",
    });
  }

  const alive = lease !== null && !isReleasedHolder(lease.holder) && lease.expiresAt.getTime() > now.getTime();
  return {
    worker: !lease ? "never" : alive ? "running" : "stopped",
    renewedAt: iso(lease?.renewedAt),
    renewedSecondsAgo: lease ? Math.max(0, Math.round((now.getTime() - lease.renewedAt.getTime()) / 1000)) : null,
    types,
    chains,
    totals: sumCounters(types),
    fxRates: { enabled: fxEnabled, status: state?.fxStatus ?? null, at: iso(state?.fxAt) },
  };
}

/**
 * Причина останнього збою ланцюжків — лише для сторінки власника. Окремо від loadWorkerStatus: його читає й публічний
 * /healthz, де текстів помилок бути не може.
 */
export async function loadChainErrors(db: DbOrTx, types: readonly string[]): Promise<Record<string, string>> {
  if (types.length === 0) return {};
  const rows = await db
    .selectDistinctOn([jobs.type], { type: jobs.type, error: jobs.lastError })
    .from(jobs)
    .where(and(inArray(jobs.type, [...types]), isNotNull(jobs.lastError)))
    .orderBy(jobs.type, desc(jobs.updatedAt));
  return Object.fromEntries(rows.map((r) => [r.type, (r.error ?? "").replace(JOB_SUPERSEDED_ERROR_PREFIX, "")]));
}
