/**
 * Резервна копія: канонічні рядки таблиць. Рядок — РІВНО текст `row_to_json(t)::text` з PostgreSQL (значення не
 * проходять через числа JavaScript), сесія — у канонічних параметрах (UTC, ISO), порядок — за первинним ключем
 * (текстові колонки — COLLATE "C", однаково в PGlite і PostgreSQL з будь-якою локаллю). Ті самі рядки читаються
 * під час копії й під час перевірки щойно відновленої бази — тож однакові дані дають однакові контрольні суми.
 * Читання — серверним курсором сторінками (обмежена пам'ять: сторінка ≈ PAGE_TARGET_CHARS символів, не більше
 * PAGE_MAX_ROWS рядків).
 */
import { sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { BACKUP_JSON_NULL_KEY } from "./format";
import { quoteIdent, quoteLiteral, rowsOf, tableRef, type BackupTableInfo } from "./catalog.server";

export const PAGE_FIRST_ROWS = 50;
export const PAGE_MAX_ROWS = 1000;
/** Орієнтовний розмір сторінки (символів JSON): ≈ 2–4 МБ пам'яті на сторінку. */
export const PAGE_TARGET_CHARS = 2_000_000;

export interface PageOptions {
  firstRows?: number;
  maxRows?: number;
  targetChars?: number;
}

/**
 * Канонічні параметри сесії (лише до кінця транзакції — set_config(…, true)): час — UTC, дати — ISO, bytea — hex.
 * Від них залежить текст row_to_json для timestamptz / interval / bytea.
 */
export async function useCanonicalSession(tx: DbOrTx): Promise<void> {
  await tx.execute(sql`select set_config('TimeZone', 'UTC', true), set_config('DateStyle', 'ISO, YMD', true),
    set_config('IntervalStyle', 'postgres', true), set_config('bytea_output', 'hex', true),
    set_config('extra_float_digits', '1', true)`);
}

/** SQL вибірки канонічних рядків таблиці (колонка `line`) у порядку первинного ключа. */
export function rowLineSql(table: BackupTableInfo): string {
  const order =
    table.primaryKey.length > 0
      ? table.primaryKey.map((k) => `t.${quoteIdent(k.name)}${k.collatable ? ' collate "C"' : ""}`).join(", ")
      : `row_to_json(t)::text collate "C"`;
  const jsonColumns = table.columns.filter((c) => c.json !== null);
  if (jsonColumns.length === 0) return `select row_to_json(t)::text as line from ${tableRef(table.name)} as t order by ${order}`;
  // JSON null у колонці json/jsonb (не SQL NULL): row_to_json дає однакове `null` — позначка "$jsonnull":[колонки].
  const marks = jsonColumns
    .map((c) => `case when ${c.json}_typeof(t.${quoteIdent(c.name)}) = 'null' then ${quoteLiteral(c.name)} end`)
    .join(", ");
  return (
    `select case when cardinality(m.n) = 0 then row_to_json(t)::text ` +
    `else left(row_to_json(t)::text, -1) || ${quoteLiteral(`,"${BACKUP_JSON_NULL_KEY}":`)} || array_to_json(m.n)::text || '}' end as line ` +
    `from ${tableRef(table.name)} as t cross join lateral (select array_remove(array[${marks}]::text[], null) as n) as m ` +
    `order by ${order}`
  );
}

const CURSOR = "ot_backup_rows";

/**
 * Канонічні рядки таблиці сторінками (серверний курсор; лише в транзакції). Розмір наступної сторінки — за
 * найдовшим рядком попередньої: ≈ targetChars символів, від 1 до maxRows рядків.
 */
export async function* readTableLines(tx: DbOrTx, table: BackupTableInfo, opts: PageOptions = {}): AsyncGenerator<string[]> {
  const maxRows = Math.max(1, opts.maxRows ?? PAGE_MAX_ROWS);
  const target = Math.max(1, opts.targetChars ?? PAGE_TARGET_CHARS);
  let size = Math.min(maxRows, Math.max(1, opts.firstRows ?? PAGE_FIRST_ROWS));
  await tx.execute(sql.raw(`declare ${CURSOR} no scroll cursor for ${rowLineSql(table)}`));
  let open = true;
  try {
    for (;;) {
      const rows = rowsOf(await tx.execute(sql.raw(`fetch forward ${size} from ${CURSOR}`)));
      if (rows.length === 0) break;
      let longest = 1;
      const lines = rows.map((r) => {
        const line = String(r.line);
        if (line.length > longest) longest = line.length;
        return line;
      });
      const full = rows.length === size;
      yield lines;
      if (!full) break;
      size = Math.min(maxRows, Math.max(1, Math.floor(target / longest)));
    }
    await tx.execute(sql.raw(`close ${CURSOR}`));
    open = false;
  } finally {
    // Перерване читання (помилка, відмова клієнта): курсор закривається разом із транзакцією; тут — лише спроба.
    if (open) await tx.execute(sql.raw(`close ${CURSOR}`)).catch(() => undefined);
  }
}
