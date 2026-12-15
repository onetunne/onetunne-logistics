/**
 * Резервна копія: відновлення в порожню базу (лише власник, лише та сама міграція, слово підтвердження).
 *
 * 1. Без блокувань: повна перевірка файлу (reader.server.ts), сумісність (міграція, таблиці й колонки), магазин копії
 *    (робочий режим: копія іншого магазину — відмова), «база порожня» (restore-rules.ts).
 * 2. ОДНА транзакція: lock_timeout 15 с, pg_advisory_xact_lock відновлення, LOCK усіх таблиць копії (ACCESS EXCLUSIVE),
 *    повторна перевірка сумісності й порожнечі → TRUNCATE … RESTART IDENTITY усіх таблиць копії (shopify_sessions і
 *    app_leases не чіпаються — сесія власника лишається) → вставка рядків файлу частинами в порядку зовнішніх ключів:
 *    `json_populate_record(NULL::таблиця, рядок)` — значення перетворює PostgreSQL (не числа JavaScript); таблиці з
 *    посиланням на себе — через тимчасову таблицю й ОДНУ вставку (зовнішній ключ перевіряється в кінці запиту) →
 *    послідовності (setval) → перевірка кожної таблиці: кількість і SHA-256 канонічних рядків бази = підсумок файлу →
 *    робота «на момент копії» не виконується вдруге (after-restore.server.ts: черга повідомлень, курсори сповіщень,
 *    дії бота, масові операції, завдання з наслідками поза застосунком) → audit `backup.restored` → COMMIT.
 *    Будь-яка розбіжність чи помилка — ROLLBACK: база лишається як була.
 * Файл читається з диска двічі (перевірка, вставка) потоком — без буферизації в пам'яті.
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { logger } from "~/lib/logger.server";
import type { DbOrTx } from "~/db/client.server";
import { writeAudit } from "~/modules/audit/audit.server";
import type { ServiceContext } from "~/server/types";
import { assertBackupOwner } from "./access.server";
import {
  currentMigration,
  loadBackupCatalog,
  quoteIdent,
  rowsOf,
  tableRef,
  type BackupCatalog,
  type BackupTableInfo,
  type MigrationInfo,
} from "./catalog.server";
import { BACKUP_JSON_NULL_KEY, isRestoreConfirmation, type BackupDataGroup, type BackupHeader, type BackupProblem, type RestoreRefusal } from "./format";
import { readTableLines, useCanonicalSession } from "./lines.server";
import { migrationRelation, readBackupStream, schemaMatches, shopCollector, type BackupCompatibility, type BackupReadLimits, DEFAULT_READ_LIMITS } from "./reader.server";
import { settleStaleWorkAfterRestore, type StaleWorkSettled } from "./after-restore.server";
import { restoreRuleFor } from "./restore-rules";

/** Межа підрахунку рядків для пояснення (більше — «понад 1000»). */
export const BLOCKER_COUNT_CAP = 1001;
/** Частина вставки: рядків і символів JSON. */
export const RESTORE_BATCH_ROWS = 500;
export const RESTORE_BATCH_CHARS = 4_000_000;
export const RESTORE_LOCK_TIMEOUT = "15s";

export interface TableCount {
  table: string;
  group: BackupDataGroup;
  /** Кількість рядків (не більше BLOCKER_COUNT_CAP). */
  rows: number;
}

export interface RestoreBlockers {
  /** Немає даних людей — відновлення дозволене. */
  empty: boolean;
  /** Дані людей (блокують відновлення). */
  blocking: TableCount[];
  /** Дані, які можна отримати знову (завантажене з Shopify, налаштування нової бази): відновлення їх замінить. */
  replaceable: TableCount[];
}

const pred = (s: string) => `coalesce((${s}), false)`;

/**
 * Чи є в базі дані людей (restore-rules.ts). Лічильники обмежені BLOCKER_COUNT_CAP. Два кроки: спершу таблиці `data`
 * (без умов або з короткими умовами — у робочій базі відповідь одразу «не порожня», без повного перегляду великих
 * таблиць), і лише в базі без них — умови `human` / `silent` таблиць `replace` (замовлення, історія дій …).
 */
export async function findRestoreBlockers(db: DbOrTx, catalog?: BackupCatalog): Promise<RestoreBlockers> {
  const tables = (catalog ?? (await loadBackupCatalog(db))).tables;
  type Part = { key: string; table: string; group: BackupDataGroup; kind: "block" | "replace"; where: string };
  const dataParts: Part[] = [];
  const replaceParts: Part[] = [];
  const part = (table: string, group: BackupDataGroup, kind: "block" | "replace", where: string): Part => ({ key: `${kind}:${table}`, table, group, kind, where });
  for (const t of tables) {
    const rule = restoreRuleFor(t.name);
    if (rule.kind === "app") continue;
    if (rule.kind === "data") {
      dataParts.push(part(t.name, rule.group, "block", rule.except ? `not ${pred(rule.except)}` : "true"));
      continue;
    }
    // replace: рядки людей (human) блокують; рядки застосунку (silent) не показуються; решта — «буде замінено».
    if (rule.human) replaceParts.push(part(t.name, rule.group, "block", pred(rule.human)));
    const listed = [rule.human ? `not ${pred(rule.human)}` : null, rule.silent ? `not ${pred(rule.silent)}` : null].filter((x) => x !== null);
    replaceParts.push(part(t.name, rule.group, "replace", listed.length > 0 ? listed.join(" and ") : "true"));
  }
  const blocking: TableCount[] = [];
  const replaceable: TableCount[] = [];
  const run = async (parts: Part[]) => {
    if (parts.length === 0) return;
    const meta = new Map(parts.map((p) => [p.key, p]));
    const query = parts
      .map((p) => `select '${p.key}'::text as k, count(*)::int as n from (select 1 from ${tableRef(p.table)} where ${p.where} limit ${BLOCKER_COUNT_CAP}) s`)
      .join(" union all ");
    for (const r of rowsOf(await db.execute(sql.raw(query)))) {
      const m = meta.get(String(r.k));
      const n = Number(r.n);
      if (!m || !(n > 0)) continue;
      (m.kind === "block" ? blocking : replaceable).push({ table: m.table, group: m.group, rows: n });
    }
  };
  await run(dataParts);
  if (blocking.length === 0) await run(replaceParts);
  return { empty: blocking.length === 0, blocking, replaceable };
}

export interface RestoreOptions {
  /** Слово підтвердження (ВІДНОВИТИ / RESTORE). */
  confirm: string;
  /** Магазин сесії Shopify (робочий режим): копія іншого магазину не відновлюється. */
  sessionShop?: string | null;
  limits?: BackupReadLimits;
  batchRows?: number;
  batchChars?: number;
  lockTimeout?: string;
}

export interface RestoreSuccess {
  ok: true;
  tables: number;
  rows: number;
  migration: MigrationInfo;
  /** Які дані нової бази замінено (див. RestoreBlockers.replaceable). */
  replaced: TableCount[];
  createdAt: string;
  /** Робота «на момент копії», яку не буде виконано вдруге (after-restore.server.ts). */
  settled: StaleWorkSettled;
}

export type RestoreFailure =
  | { ok: false; refusal: "file"; problem: BackupProblem; table?: string }
  | { ok: false; refusal: "not_empty"; blockers: RestoreBlockers }
  | { ok: false; refusal: "migration" | "schema"; compatibility: BackupCompatibility }
  | { ok: false; refusal: "mismatch"; table: string }
  | { ok: false; refusal: Exclude<RestoreRefusal, "not_empty" | "migration" | "schema" | "mismatch"> };

export type RestoreOutcome = RestoreSuccess | RestoreFailure;

class RestoreAbort extends Error {
  constructor(readonly outcome: RestoreFailure) {
    super(`restore refused: ${outcome.refusal}`);
    this.name = "RestoreAbort";
  }
}

function fileSource(filePath: string): AsyncIterable<Uint8Array> {
  return fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
}

/** Сумісність заголовка файлу з каталогом цієї бази. */
function compatibilityOf(header: BackupHeader, current: MigrationInfo | null, catalog: BackupCatalog): BackupCompatibility {
  return {
    migration: migrationRelation(header.migration, current),
    schema: schemaMatches(header, catalog) && catalog.cyclic.length === 0 && catalog.externalReferences.length === 0,
    current,
    file: header.migration,
  };
}

/**
 * Запит вставки частини рядків: дані — ОДИН параметр (JSON-масив рядків файлу), текст SQL — лише з каталогу бази
 * (ідентифікатори в лапках). JSON null у колонці json/jsonb відновлюється за позначкою "$jsonnull".
 */
export function insertBatchStatement(table: BackupTableInfo, target: string, overriding: boolean): (json: string) => SQL {
  const columns = table.columns.filter((c) => !c.generated);
  const names = columns.map((c) => quoteIdent(c.name)).join(", ");
  const nullMark = `(e.v -> '${BACKUP_JSON_NULL_KEY}')`;
  const exprs = columns
    .map((c) =>
      c.json
        ? `case when ${nullMark} is not null and ${nullMark}::jsonb @> '${JSON.stringify([c.name]).replace(/'/g, "''")}'::jsonb then 'null'::${c.json} else r.${quoteIdent(c.name)} end`
        : `r.${quoteIdent(c.name)}`,
    )
    .join(", ");
  const head = sql.raw(`insert into ${target} (${names})${overriding ? " overriding system value" : ""} select ${exprs} from json_array_elements(`);
  const tail = sql.raw(`::json) as e(v) cross join lateral json_populate_record(null::${tableRef(table.name)}, e.v) as r`);
  return (json) => sql`${head}${json}${tail}`;
}

const STAGE = "ot_restore_stage";

/** Помилки даних PostgreSQL (клас 22 — неправильне значення, 23 — обмеження): файл не відповідає схемі. */
function isDataError(code: unknown): boolean {
  return typeof code === "string" && /^2[23][0-9A-Z]{3}$/.test(code);
}

/**
 * Відновити базу з файлу копії (шлях на диску). Відмови — `{ ok: false, refusal }`; інші помилки (база, диск)
 * передаються викликачу (маршрут показує загальну помилку). Нічого не змінюється, якщо результат не `ok: true`.
 */
export async function restoreBackupFromFile(
  ctx: Pick<ServiceContext, "db" | "actor" | "now" | "mode">,
  filePath: string,
  opts: RestoreOptions,
): Promise<RestoreOutcome> {
  assertBackupOwner(ctx.actor);
  if (!isRestoreConfirmation(opts.confirm)) return { ok: false, refusal: "confirmation" };
  const limits = opts.limits ?? DEFAULT_READ_LIMITS;

  // 1. Перевірка файлу без блокувань.
  const shop = shopCollector();
  const pre = await readBackupStream(fileSource(filePath), shop.visitor, limits);
  if (!pre.ok) return { ok: false, refusal: "file", problem: pre.problem, ...(pre.table ? { table: pre.table } : {}) };
  const header = pre.header;
  const footer = pre.footer;
  {
    const catalog = await loadBackupCatalog(ctx.db);
    const compatibility = compatibilityOf(header, await currentMigration(ctx.db), catalog);
    if (compatibility.migration !== "same") return { ok: false, refusal: "migration", compatibility };
    if (!compatibility.schema) return { ok: false, refusal: "schema", compatibility };
    const backupShop = shop.shop();
    if (ctx.mode === "production" && backupShop && opts.sessionShop && backupShop !== opts.sessionShop) return { ok: false, refusal: "shop" };
    const blockers = await findRestoreBlockers(ctx.db, catalog);
    if (!blockers.empty) return { ok: false, refusal: "not_empty", blockers };
  }

  // 2. Одна транзакція.
  const batchRows = Math.max(1, opts.batchRows ?? RESTORE_BATCH_ROWS);
  const batchChars = Math.max(1, opts.batchChars ?? RESTORE_BATCH_CHARS);
  try {
    return await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('lock_timeout', ${opts.lockTimeout ?? RESTORE_LOCK_TIMEOUT}, true)`);
      await useCanonicalSession(tx);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('ot:backup-restore'))`);
      const catalog = await loadBackupCatalog(tx);
      const compatibility = compatibilityOf(header, await currentMigration(tx), catalog);
      if (compatibility.migration !== "same") throw new RestoreAbort({ ok: false, refusal: "migration", compatibility });
      if (!compatibility.schema) throw new RestoreAbort({ ok: false, refusal: "schema", compatibility });
      const allTables = catalog.tables.map((t) => tableRef(t.name)).join(", ");
      await tx.execute(sql.raw(`lock table ${allTables} in access exclusive mode`));
      const blockers = await findRestoreBlockers(tx, catalog);
      if (!blockers.empty) throw new RestoreAbort({ ok: false, refusal: "not_empty", blockers });
      await tx.execute(sql.raw(`truncate table ${allTables} restart identity`));

      const byName = new Map(catalog.tables.map((t) => [t.name, t]));
      let table: BackupTableInfo | null = null;
      let batch: string[] = [];
      let chars = 0;
      const flush = async () => {
        if (!table || batch.length === 0) return;
        const json = `[${batch.join(",")}]`;
        batch = [];
        chars = 0;
        const target = table.selfReferencing ? STAGE : tableRef(table.name);
        await tx.execute(insertBatchStatement(table, target, table.identityAlways && !table.selfReferencing)(json));
      };
      const second = await readBackupStream(
        fileSource(filePath),
        {
          async onTableStart(name) {
            table = byName.get(name) ?? null;
            if (!table) throw new RestoreAbort({ ok: false, refusal: "schema", compatibility });
            if (table.selfReferencing) await tx.execute(sql.raw(`create temp table ${STAGE} (like ${tableRef(table.name)}) on commit drop`));
          },
          async onRow(_name, line) {
            batch.push(line.toString("utf8"));
            chars += line.length;
            if (batch.length >= batchRows || chars >= batchChars) await flush();
          },
          async onTableEnd() {
            await flush();
            const t = table;
            if (t?.selfReferencing) {
              const cols = t.columns.filter((c) => !c.generated).map((c) => quoteIdent(c.name)).join(", ");
              await tx.execute(
                sql.raw(`insert into ${tableRef(t.name)} (${cols})${t.identityAlways ? " overriding system value" : ""} select ${cols} from ${STAGE}`),
              );
              await tx.execute(sql.raw(`drop table ${STAGE}`));
            }
            table = null;
          },
        },
        limits,
      );
      if (!second.ok) throw new RestoreAbort({ ok: false, refusal: "file", problem: second.problem, ...(second.table ? { table: second.table } : {}) });

      // Послідовності: значення з копії, але не менше за max(id) + 1.
      for (const s of header.sequences) {
        const seq = catalog.sequences.find((x) => x.table === s.table && x.column === s.column);
        if (!seq) throw new RestoreAbort({ ok: false, refusal: "schema", compatibility });
        await tx.execute(
          sql.raw(
            `select setval('${seq.sequence.replace(/'/g, "''")}'::regclass, greatest(${BigInt(s.next).toString()}::bigint, ` +
              `coalesce((select max(${quoteIdent(s.column)}) from ${tableRef(s.table)}), 0)::bigint + 1), false)`,
          ),
        );
      }

      // Перевірка відновленого: кожна таблиця — ті самі рядки, що в копії (кількість і SHA-256).
      const expected = new Map(footer.tables.map((t) => [t.name, t]));
      for (const t of catalog.tables) {
        const want = expected.get(t.name);
        const hash = createHash("sha256");
        let rows = 0;
        for await (const lines of readTableLines(tx, t)) {
          hash.update(`${lines.join("\n")}\n`, "utf8");
          rows += lines.length;
        }
        if (!want || want.rows !== rows || want.sha256 !== hash.digest("hex")) throw new RestoreAbort({ ok: false, refusal: "mismatch", table: t.name });
      }

      // Робота «на момент копії» вдруге не виконується (черга повідомлень, курсори, дії бота, масові операції, завдання
      // з наслідками поза застосунком) — ПІСЛЯ перевірки, у тій самій транзакції (after-restore.server.ts).
      const settled = await settleStaleWorkAfterRestore(tx, ctx.now());

      await writeAudit(tx, ctx.actor, "backup.restored", { type: "backup" }, {
        tables: footer.tables.length,
        rows: footer.rows,
        migrationIdx: header.migration.idx,
        migrationTag: header.migration.tag,
        replacedTables: blockers.replaceable.length,
        staleOutbox: settled.outbox,
        staleConfirmations: settled.confirmations,
        staleBulkOperations: settled.bulkOperations,
        staleJobs: settled.jobs,
      });
      return {
        ok: true as const,
        tables: footer.tables.length,
        rows: footer.rows,
        migration: header.migration,
        replaced: blockers.replaceable,
        createdAt: header.createdAt,
        settled,
      };
    });
  } catch (e) {
    if (e instanceof RestoreAbort) return e.outcome;
    const code = (e as { code?: unknown; cause?: { code?: unknown } } | null)?.code ?? (e as { cause?: { code?: unknown } } | null)?.cause?.code;
    // Таблиці зайняті іншою транзакцією (lock_timeout) або взаємоблокування — «спробуйте ще раз».
    if (code === "55P03" || code === "40P01") return { ok: false, refusal: "locked" };
    if (isDataError(code)) {
      logger.warn("backup.restore_data_error", { code: String(code) });
      return { ok: false, refusal: "file", problem: "corrupted" };
    }
    throw e;
  }
}
