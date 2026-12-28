/**
 * Фонова робота у відповіді /healthz (робоче середовище): чи працює обробник, чи нічого не загублено й не запізнюється, чи
 * автоматичне заповнення вже виконала саме ця версія. Так розгортання перевіряють без доступу до бази й сторінок власника.
 *
 * Адреса публічна. МАЄ: лише фіксовані слова, часи фонових завдань і кількість ВИДІВ завдань із проблемою (кількість самих
 * завдань видала б кількість замовлень). НІКОЛИ: домен магазину, номери, кількість і суми замовлень, час останнього
 * замовлення, тексти помилок, id обробника, назви налаштувань і правил. Нове поле — через тест tests/ops/healthz-background.
 *
 * Render опитує /healthz кожні кілька секунд і чекає щонайбільше 5 с, а після хвилини збоїв перезапускає сервер
 * (render.com/docs/health-checks). Тому відповідь діє 30 с, кожен запит обмежено 1,5 с, усе разом — 2,5 с (вільного
 * з'єднання з пулу можна чекати до 30 с), а будь-який збій → null: на код відповіді (200 / 503) цей блок не впливає.
 */
import { sql } from "drizzle-orm";
import { runtimeErrorLogFields, type Db } from "~/db/client.server";
import { logger } from "~/lib/logger.server";
import { loadAutoConfigState } from "~/modules/autoconfig/engine.server";
import { AUTO_RULE_STATES, type AutoRuleState } from "~/modules/autoconfig/types";
import { FINANCE_JOB } from "~/modules/finance/jobs";
import { loadWorkerStatus, type JobCounters, type WorkerStatus } from "~/modules/jobs/status.server";
import { MESSENGER_JOB } from "~/modules/messenger/jobs";
import { JOB } from "~/modules/shopify-sync/jobs";

const CACHE_MS = 30_000;
const STATEMENT_TIMEOUT_MS = 1_500;
const DEADLINE_MS = 2_500;

export interface HealthBackground {
  worker: WorkerStatus["worker"];
  renewedSecondsAgo: number | null;
  /** Скільки видів завдань: запізнюється / чекає повтору / не виконано й збоїв за добу. 0 — проблем немає. */
  overdue: number;
  retrying: number;
  dead24h: number;
  failed24h: number;
  /** Загублені ланцюжки за розкладом. */
  missingChains: number;
  /** Останній успіх (без часу синхронізації замовлень: з нього видно, коли є продажі). */
  lastOk: Record<"tracking" | "financeReconcile" | "catalog" | "notifications", string | null>;
  /** at — остання спроба, тож читати лише разом зі status. */
  fxRates: { enabled: boolean; status: "ok" | "empty" | "error" | null; at: string | null };
  /** currentBuild — усі правила виконала версія, що відповідає; далі — кількість правил за станом. null — ще не було. */
  autoConfig: ({ currentBuild: boolean } & Record<AutoRuleState, number>) | null;
}

const cache = new WeakMap<Db, { at: number; answer: Promise<HealthBackground | null> }>();

/** Блок `background` для /healthz: `commit` — коміт цього екземпляра (7 знаків). Ніколи не відхиляється: збій → null. */
export function loadHealthBackground(db: Db, commit: string | null): Promise<HealthBackground | null> {
  const now = new Date();
  const cached = cache.get(db);
  const age = cached ? now.getTime() - cached.at : -1;
  if (cached && age >= 0 && age < CACHE_MS) return cached.answer;
  // Кешується й проміс (одночасні опитування — один запит), і null (перевантажена база не отримує нових запитів).
  const answer = withDeadline(read(db, commit, now)).catch((e: unknown) => {
    logger.warn("health.background_failed", runtimeErrorLogFields(e));
    return null;
  });
  cache.set(db, { at: now.getTime(), answer });
  return answer;
}

async function withDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("health background deadline"), { code: "HEALTH_DEADLINE" })), DEADLINE_MS);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function read(db: Db, commit: string | null, now: Date): Promise<HealthBackground> {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql.raw(`set local statement_timeout = ${STATEMENT_TIMEOUT_MS}`));
      const status = await loadWorkerStatus(tx, now);
      const autoConfig = await loadAutoConfigState({ db: tx as unknown as Db, mode: "production" });
      const kinds = (counter: keyof JobCounters) => status.types.filter((t) => t[counter] > 0).length;
      const lastOk = (type: string) => status.types.find((t) => t.type === type)?.lastOkAt ?? null;
      const { fxRates } = status;
      return {
        worker: status.worker,
        renewedSecondsAgo: status.renewedSecondsAgo,
        overdue: kinds("overdue"),
        retrying: kinds("retrying"),
        dead24h: kinds("dead24h"),
        failed24h: kinds("failed24h"),
        missingChains: status.chains.filter((c) => c.missing).length,
        lastOk: {
          tracking: lastOk(JOB.trackingPoll),
          financeReconcile: lastOk(FINANCE_JOB.reconcile),
          catalog: lastOk(JOB.productsPage),
          notifications: lastOk(MESSENGER_JOB.notify),
        },
        fxRates: {
          enabled: fxRates.enabled,
          // error:<код> → error: код відповіді зовнішньої служби — внутрішня деталь.
          status: fxRates.status === null ? null : fxRates.status === "ok" || fxRates.status === "empty" ? fxRates.status : "error",
          at: fxRates.at,
        },
        autoConfig: autoConfig && {
          currentBuild: commit !== null && autoConfig.build?.trim().toLowerCase().slice(0, 7) === commit,
          ...(Object.fromEntries(AUTO_RULE_STATES.map((s) => [s, autoConfig.results.filter((r) => r.state === s).length])) as Record<AutoRuleState, number>),
        },
      };
    },
    { accessMode: "read only" },
  );
}
