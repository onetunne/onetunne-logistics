import { randomUUID } from "node:crypto";
import { runtimeErrorLogFields, runtimeRetryDelayMs, type Db } from "~/db/client.server";
import { logger, redact } from "~/lib/logger.server";
import { DomainError } from "~/lib/errors";
import { ShopifyApiError } from "~/integrations/shopify/admin-client.server";
import {
  claimJob,
  completeJob,
  failJob,
  heartbeatJob,
  JOB_HEARTBEAT_MS,
  LEASE_WORKER_PREFIX,
  releaseJob,
  REVIVE_EVERY_MS,
  reviveUnknownTypeJobs,
  type JobRow,
} from "./queue.server";
import {
  acquireLease,
  JOB_WORKER_LEASE,
  LEASE_CLAIM_MARGIN_MS,
  LEASE_RENEW_MS,
  LEASE_TTL_MS,
  leadershipDecision,
  MISSING_LEASE_GRACE_MS,
  readLease,
  releaseLease,
  renewLease,
  UNRELEASED_LEASE_GRACE_MS,
  type LeadershipDecision,
} from "./lease.server";

export interface JobHandler {
  run(job: JobRow): Promise<void>;
  /** Викликається, коли завдання остаточно не вдалося (dead). */
  onDead?(job: JobRow, error: string): Promise<void>;
}

export type JobHandlers = Record<string, JobHandler>;

/**
 * Текст помилки для `jobs.last_error` і `onDead` (етап 6, S5, R7-27; docs/stage6-design.md §14.2): `jobs.last_error`
 * зберігається без маскування й показується на сторінках (синхронізація Shopify, картка замовлення), тому лише те, що
 * лишає логер (`redact`): назва помилки, код SQLSTATE / код помилки, безпечний перший рядок повідомлення (помилка
 * запиту Drizzle «Failed query: <SQL> params: <значення>» → «Database query failed»; телефони / email замасковано).
 * Ніколи — текст SQL чи параметри.
 */
export function jobErrorMessage(error: unknown): string {
  const r = redact(error instanceof Error ? error : new Error(String(error))) as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof r.name === "string" && r.name ? r.name : "Error";
  const message = typeof r.message === "string" ? r.message.trim() : "";
  const code = typeof r.code === "string" ? r.code : null;
  const text = message || name;
  return code ? `${text} [${code}]` : text;
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof ShopifyApiError) return error.retryable;
  if (error instanceof DomainError) return false;
  return true;
}

/** jobs.last_error завдання, яке після вичерпання спроб знову лишилося незавершеним (процес загинув). */
export const JOB_ABANDONED_ERROR = "job.abandoned: the process stopped during the last attempt";

export interface RunJobsOptions {
  workerId?: string;
  limit?: number;
  /** Годинник (тести); типово — системний. */
  now?: () => Date;
  /** Перевірка перед КОЖНИМ захопленням (лідер: оренда ще дійсна й зупинки немає). false — більше не брати. */
  canClaim?: () => boolean;
  /** Назва оренди: завдання береться лише поки оренда в базі належить workerId (у тому самому запиті). */
  lease?: string;
  /** Пульс виконуваного завдання (locked_at) з цим інтервалом — інший обробник не вважатиме його покинутим. */
  heartbeatMs?: number;
  /** Виконується завдання / завершилося (журнал зупинки). */
  onJob?: (job: JobRow | null) => void;
}

/** Як часто лідер поновлює ланцюжки за розкладом (JobWorkerOptions.onEnsure). */
export const ENSURE_CHAINS_EVERY_MS = 30 * 60_000;

/**
 * Завдання, що виконується довше за це (мс), записується в журнал `job.long_running` (тип і хвилини; далі — раз на такий
 * самий проміжок). Діагностика зависання: поки завдання не завершилось, наступні в черзі чекають (аудит стабільності).
 */
export const JOB_LONG_RUNNING_MS = 15 * 60_000;

/** Пульс виконуваного завдання: доки обробник працює (і під час зупинки процесу), locked_at оновлюється. */
function startHeartbeat(db: Db, job: JobRow, now: () => Date, everyMs: number): () => void {
  let busy = false;
  const startedMs = now().getTime();
  let nextLongRunningMs = startedMs + JOB_LONG_RUNNING_MS;
  const timer = setInterval(() => {
    const nowMs = now().getTime();
    if (nowMs >= nextLongRunningMs) {
      nextLongRunningMs = nowMs + JOB_LONG_RUNNING_MS;
      logger.warn("job.long_running", { type: job.type, minutes: Math.floor((nowMs - startedMs) / 60_000) });
    }
    if (busy) return;
    busy = true;
    heartbeatJob(db, job, now())
      .catch((e) => logger.warn("job.heartbeat_failed", { type: job.type, ...runtimeErrorLogFields(e) }))
      .finally(() => {
        busy = false;
      });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Обробляє готові завдання до вичерпання черги або ліміту. Повертає кількість оброблених. Береться лише тип, для якого
 * є обробник у `handlers`: завдання іншого типу (новіша версія) лишається в черзі, а не стає dead.
 */
export async function runJobsOnce(db: Db, handlers: JobHandlers, opts: RunJobsOptions = {}): Promise<number> {
  const workerId = opts.workerId ?? `w-${process.pid}`;
  const clock = opts.now ?? (() => new Date());
  const types = Object.keys(handlers);
  let processed = 0;
  while (processed < (opts.limit ?? 20)) {
    if (opts.canClaim && !opts.canClaim()) break;
    const job = await claimJob(db, workerId, clock(), { types, lease: opts.lease });
    if (!job) break;
    processed++;
    const handler = handlers[job.type];
    if (!handler) {
      // Недосяжно (захоплюються лише типи з обробником) — повернути без витрати спроби.
      await releaseJob(db, job);
      break;
    }
    if (job.attempts > job.maxAttempts) {
      // Повторно захоплене покинуте завдання (процес загинув під час виконання), а спроби вже вичерпано: не запускати
      // знову — завдання, яке «вбиває» процес (напр. брак пам'яті), інакше перезапускало б сервіс безкінечно.
      const outcome = await failJob(db, job, JOB_ABANDONED_ERROR, false);
      logger.warn("job.abandoned", { type: job.type, attempts: job.attempts, outcome });
      if (outcome === "dead") await handler.onDead?.(job, JOB_ABANDONED_ERROR).catch(() => undefined);
      continue;
    }
    opts.onJob?.(job);
    const stopBeat = opts.heartbeatMs ? startHeartbeat(db, job, clock, opts.heartbeatMs) : null;
    try {
      try {
        await handler.run(job);
      } finally {
        stopBeat?.();
      }
      if (!(await completeJob(db, job))) logger.warn("job.lost", { type: job.type, workerId });
    } catch (e) {
      const message = jobErrorMessage(e);
      const outcome = await failJob(db, job, message, isRetryable(e));
      logger.warn("job.failed", { type: job.type, attempts: job.attempts, outcome, error: e });
      if (outcome === "dead") await handler.onDead?.(job, message).catch(() => undefined);
    } finally {
      opts.onJob?.(null);
    }
  }
  return processed;
}

export interface JobWorkerOptions {
  /** Інтервал кроків (взяти / подовжити оренду, обробити готові завдання). */
  intervalMs?: number;
  /** Перший крок після старту. */
  firstTickMs?: number;
  /** id процесу-обробника; типово `wl-<uuid>` (випадковий на процес). */
  workerId?: string;
  leaseName?: string;
  ttlMs?: number;
  renewEveryMs?: number;
  claimMarginMs?: number;
  /** Пауза після старту, якщо попередній власник не звільнив оренду (UNRELEASED_LEASE_GRACE_MS). */
  graceMs?: number;
  /** Пауза після старту, якщо рядка оренди немає (MISSING_LEASE_GRACE_MS). */
  missingGraceMs?: number;
  /** Старт процесу (мс); типово — з process.uptime(). */
  startedAtMs?: number;
  heartbeatMs?: number;
  /** Як часто лідер повторює відродження завдань невідомого типу (перший раз — одразу після взяття оренди). */
  reviveEveryMs?: number;
  /** Скільки завдань за крок. */
  limit?: number;
  now?: () => Date;
  /** Обов'язки нового лідера (планування ланцюжків); збій — повтор із затримкою 5 с … 5 хв (runtimeRetryDelayMs). */
  onLeadership?: () => Promise<void>;
  /**
   * Поновлення ланцюжків тим самим лідером, раз на ensureEveryMs після onLeadership: загублена ланка (завдання «не
   * виконано» або видалене) повертається сама, а не після наступного перезапуску. Має бути ідемпотентним.
   */
  onEnsure?: () => Promise<void>;
  ensureEveryMs?: number;
}

export interface WorkerShutdownResult {
  /** Поточне завдання завершилося до тайм-ауту (або його не було). */
  finished: boolean;
  /** Оренду звільнено (позначка released:) — наступний екземпляр бере роботу одразу. */
  released: boolean;
}

export interface JobWorker {
  readonly workerId: string;
  /** Один крок: лідерство (взяти / подовжити) → обов'язки лідера → завдання. Кількість оброблених завдань. */
  step(): Promise<number>;
  /** Запуск циклу кроків і таймера подовження оренди. */
  start(): void;
  /**
   * Зупинка (SIGTERM): більше не брати завдань, дочекатися поточного (≤ timeoutMs), звільнити оренду. Завдання, що не
   * встигло, лишається running і пульсує, поки процес живий; після його смерті інший обробник перехопить його через
   * ORPHANED_JOB_MS (повтор — ідемпотентні обробники).
   */
  shutdown(timeoutMs?: number): Promise<WorkerShutdownResult>;
  /** Негайна зупинка без очікування й без звільнення оренди (аварійно; тести — «процес загинув»). */
  stop(): void;
  isLeader(): boolean;
}

/** Типовий id обробника з орендою: випадковий на процес, без секретів. */
export function newLeaseWorkerId(): string {
  return `${LEASE_WORKER_PREFIX}${randomUUID()}`;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

class LeaderJobWorker implements JobWorker {
  readonly workerId: string;
  private readonly leaseName: string;
  private readonly ttlMs: number;
  private readonly renewEveryMs: number;
  private readonly claimMarginMs: number;
  private readonly graceMs: number;
  private readonly missingGraceMs: number;
  private readonly startedAtMs: number;
  private readonly heartbeatMs: number;
  private readonly reviveEveryMs: number;
  private readonly intervalMs: number;
  private readonly firstTickMs: number;
  private readonly limit: number;
  private readonly clock: () => Date;
  private readonly onLeadership?: () => Promise<void>;
  private readonly onEnsure?: () => Promise<void>;
  private readonly ensureEveryMs: number;

  private leader = false;
  private stopping = false;
  private started = false;
  private validUntilMs = 0;
  private renewedAtMs = 0;
  private setupDone = false;
  private setupAttempts = 0;
  private setupRetryAtMs = 0;
  private nextEnsureAtMs = 0;
  private nextReviveAtMs = 0;
  private waiting: string | null = null;
  private currentJobType: string | null = null;
  private inflight: Promise<number> | undefined;
  private renewing: Promise<void> | undefined;
  private tickTimer: ReturnType<typeof setTimeout> | undefined;
  private renewTimer: ReturnType<typeof setInterval> | undefined;
  private shutdownPromise: Promise<WorkerShutdownResult> | undefined;
  /** Після зупинки (shutdown / stop) оренда більше не подовжується. */
  private shutdownDone = false;

  constructor(
    private readonly db: Db,
    private readonly handlers: JobHandlers,
    opts: JobWorkerOptions,
  ) {
    this.workerId = opts.workerId ?? newLeaseWorkerId();
    this.leaseName = opts.leaseName ?? JOB_WORKER_LEASE;
    this.ttlMs = opts.ttlMs ?? LEASE_TTL_MS;
    this.renewEveryMs = opts.renewEveryMs ?? LEASE_RENEW_MS;
    this.claimMarginMs = opts.claimMarginMs ?? LEASE_CLAIM_MARGIN_MS;
    this.graceMs = opts.graceMs ?? UNRELEASED_LEASE_GRACE_MS;
    this.missingGraceMs = opts.missingGraceMs ?? MISSING_LEASE_GRACE_MS;
    this.startedAtMs = opts.startedAtMs ?? Date.now() - process.uptime() * 1000;
    this.heartbeatMs = opts.heartbeatMs ?? JOB_HEARTBEAT_MS;
    this.reviveEveryMs = opts.reviveEveryMs ?? REVIVE_EVERY_MS;
    this.intervalMs = opts.intervalMs ?? 3000;
    this.firstTickMs = opts.firstTickMs ?? 1000;
    this.limit = opts.limit ?? 20;
    this.clock = opts.now ?? (() => new Date());
    this.onLeadership = opts.onLeadership;
    this.onEnsure = opts.onEnsure;
    this.ensureEveryMs = opts.ensureEveryMs ?? ENSURE_CHAINS_EVERY_MS;
  }

  isLeader(): boolean {
    return this.leader;
  }

  /** Лідер, оренда ще дійсна за місцевим годинником (із запасом) і зупинки немає. */
  private canClaim(): boolean {
    return !this.stopping && this.leader && this.clock().getTime() < this.validUntilMs;
  }

  step(): Promise<number> {
    if (this.inflight) return this.inflight;
    const p = this.doStep().finally(() => {
      if (this.inflight === p) this.inflight = undefined;
    });
    this.inflight = p;
    return p;
  }

  private async doStep(): Promise<number> {
    if (this.stopping) return 0;
    if (!this.leader) await this.tryLead();
    else if (this.clock().getTime() - this.renewedAtMs >= this.renewEveryMs) await this.renew();
    // Обов'язки лідера й завдання — лише поки оренда дійсна (подовження могли не вдатися).
    if (!this.canClaim()) return 0;
    await this.leaderDuties();
    return runJobsOnce(this.db, this.handlers, {
      workerId: this.workerId,
      limit: this.limit,
      now: this.clock,
      canClaim: () => this.canClaim(),
      lease: this.leaseName,
      heartbeatMs: this.heartbeatMs,
      onJob: (job) => {
        this.currentJobType = job?.type ?? null;
      },
    });
  }

  private noteWaiting(decision: Extract<LeadershipDecision, { eligible: false }> | { reason: "taken" }) {
    if (this.waiting === decision.reason) return;
    this.waiting = decision.reason;
    const waitMs = "retryAtMs" in decision ? Math.max(0, decision.retryAtMs - this.clock().getTime()) : null;
    logger.info("job.leader_waiting", { workerId: this.workerId, reason: decision.reason, waitMs });
  }

  private async tryLead(): Promise<void> {
    const now = this.clock();
    const row = await readLease(this.db, this.leaseName);
    const decision = leadershipDecision(row, {
      holder: this.workerId,
      nowMs: now.getTime(),
      startedAtMs: this.startedAtMs,
      graceMs: this.graceMs,
      missingGraceMs: this.missingGraceMs,
    });
    if (!decision.eligible) return this.noteWaiting(decision);
    const got = await acquireLease(this.db, this.leaseName, this.workerId, now, this.ttlMs);
    if (!got) return this.noteWaiting({ reason: "taken" });
    this.leader = true;
    this.waiting = null;
    this.renewedAtMs = now.getTime();
    this.validUntilMs = now.getTime() + this.ttlMs - this.claimMarginMs;
    this.setupDone = false;
    this.setupAttempts = 0;
    this.setupRetryAtMs = 0;
    this.nextReviveAtMs = 0;
    logger.info("job.leader_acquired", { workerId: this.workerId, previous: decision.previous });
  }

  /** Подовження (крок або таймер під час довгого завдання; одночасно — одне). Втрата → більше не брати завдань. */
  private renew(): Promise<void> {
    this.renewing ??= (async () => {
      const base = this.clock();
      try {
        const row = await renewLease(this.db, this.leaseName, this.workerId, base, this.ttlMs);
        if (row) {
          this.renewedAtMs = base.getTime();
          this.validUntilMs = base.getTime() + this.ttlMs - this.claimMarginMs;
        } else if (this.leader) {
          this.leader = false;
          this.validUntilMs = 0;
          logger.warn("job.leader_lost", { workerId: this.workerId });
        }
      } catch (e) {
        // Не подовжено (база недоступна): після validUntil захоплення зупиниться саме, оренда спливе.
        logger.warn("job.lease_renew_failed", { workerId: this.workerId, ...runtimeErrorLogFields(e) });
      }
    })().finally(() => {
      this.renewing = undefined;
    });
    return this.renewing;
  }

  private async leaderDuties(): Promise<void> {
    if (!this.setupDone && this.clock().getTime() >= this.setupRetryAtMs) {
      try {
        await this.onLeadership?.();
        this.setupDone = true;
        this.setupAttempts = 0;
        this.nextEnsureAtMs = this.clock().getTime() + this.ensureEveryMs;
      } catch (e) {
        // Завдання тим часом обробляються; повтор — не на кожному кроці (журнал без тексту помилки).
        this.setupAttempts++;
        const retryInMs = runtimeRetryDelayMs(this.setupAttempts);
        this.setupRetryAtMs = this.clock().getTime() + retryInMs;
        logger.error("job.leader_setup_failed", { workerId: this.workerId, ...runtimeErrorLogFields(e), attempt: this.setupAttempts, retryInMs });
      }
    }
    const nowMs = this.clock().getTime();
    // Поки onLeadership не вдалося, ланцюжки поновлює його власний повтор (частіше).
    if (this.onEnsure && this.setupDone && nowMs >= this.nextEnsureAtMs) {
      this.nextEnsureAtMs = nowMs + this.ensureEveryMs;
      try {
        await this.onEnsure();
      } catch (e) {
        logger.error("job.ensure_failed", { workerId: this.workerId, ...runtimeErrorLogFields(e) });
      }
    }
    if (nowMs >= this.nextReviveAtMs) {
      this.nextReviveAtMs = nowMs + this.reviveEveryMs;
      try {
        await reviveUnknownTypeJobs(this.db, Object.keys(this.handlers), { now: new Date(nowMs) });
      } catch (e) {
        logger.error("job.revive_failed", { workerId: this.workerId, ...runtimeErrorLogFields(e) });
      }
    }
  }

  start(): void {
    if (this.started || this.stopping) return;
    this.started = true;
    const loop = async () => {
      this.tickTimer = undefined;
      if (this.stopping) return;
      try {
        await this.step();
      } catch (e) {
        logger.error("job.worker_error", { error: e });
      }
      if (!this.stopping) {
        this.tickTimer = setTimeout(loop, this.intervalMs);
        this.tickTimer.unref?.();
      }
    };
    this.tickTimer = setTimeout(loop, this.firstTickMs);
    this.tickTimer.unref?.();
    // Окремий таймер: оренда подовжується й тоді, коли крок зайнятий довгим завданням.
    this.renewTimer = setInterval(() => {
      if (this.leader && !this.shutdownDone) void this.renew();
    }, this.renewEveryMs);
    this.renewTimer.unref?.();
    logger.info("job.worker_started", { workerId: this.workerId });
  }

  private clearTimers() {
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.tickTimer = undefined;
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = undefined;
  }

  stop(): void {
    this.stopping = true;
    this.shutdownDone = true;
    this.clearTimers();
  }

  shutdown(timeoutMs = 20_000): Promise<WorkerShutdownResult> {
    this.shutdownPromise ??= (async () => {
      this.stopping = true;
      if (this.tickTimer) clearTimeout(this.tickTimer);
      this.tickTimer = undefined;
      // Поточне завдання (якщо є) завершується; оренда тим часом подовжується таймером.
      const inflight = this.inflight;
      const done = inflight?.then(
        () => true,
        () => true,
      );
      const finished = done ? await Promise.race([done, sleep(timeoutMs).then(() => false)]) : true;
      this.shutdownDone = true;
      this.clearTimers();
      if (this.renewing) await this.renewing.catch(() => undefined);
      let released = false;
      try {
        released = await releaseLease(this.db, this.leaseName, this.workerId, this.clock());
      } catch (e) {
        logger.warn("job.lease_release_failed", { workerId: this.workerId, ...runtimeErrorLogFields(e) });
      }
      this.leader = false;
      if (!finished) logger.warn("job.shutdown_timeout", { workerId: this.workerId, type: this.currentJobType, timeoutMs });
      logger.info("job.worker_stopped", { workerId: this.workerId, finished, released });
      return { finished, released };
    })();
    return this.shutdownPromise;
  }
}

/** Обробник з орендою лідера без запуску циклу (тести керують кроками через step()). */
export function createJobWorker(db: Db, handlers: JobHandlers, opts: JobWorkerOptions = {}): JobWorker {
  return new LeaderJobWorker(db, handlers, opts);
}

/**
 * Фоновий обробник у процесі сервера (опитування БД). Стан — у БД, тому перезапуск безпечний. Серед екземплярів сервера
 * завдання бере лише власник оренди `job-worker` (lease.server.ts): він же планує ланцюжки (onLeadership), поновлює їх
 * (onEnsure) і відроджує завдання, які стара версія позначила dead через невідомий їй тип.
 */
export function startJobWorker(db: Db, handlers: JobHandlers, opts: JobWorkerOptions = {}): JobWorker {
  const worker = createJobWorker(db, handlers, opts);
  worker.start();
  return worker;
}
