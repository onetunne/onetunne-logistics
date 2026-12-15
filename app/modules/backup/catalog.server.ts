/**
 * Резервна копія: опис таблиць бази з каталогу PostgreSQL (pg_class / pg_attribute / pg_constraint / pg_depend) — без
 * переліку в коді, тож нова таблиця схеми потрапляє в копію сама. Порядок таблиць — за зовнішніми ключами (батьківські
 * першими; рівні — за назвою), тож копія й відновлення однакові в PGlite і PostgreSQL.
 */
import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { MIGRATIONS_FOLDER } from "~/db/migrate.server";
import { BACKUP_EXCLUDED_TABLES } from "./format";

export interface BackupColumnInfo {
  name: string;
  /** json / jsonb: значення JSON null позначається окремо (row_to_json не відрізняє його від SQL NULL). */
  json: "json" | "jsonb" | null;
  /** Колонка GENERATED … STORED — не вставляється (обчислюється сама). */
  generated: boolean;
}

export interface BackupTableInfo {
  name: string;
  columns: BackupColumnInfo[];
  /** Первинний ключ у порядку ключа; collatable — текстові колонки (упорядкування COLLATE "C"). */
  primaryKey: Array<{ name: string; collatable: boolean }>;
  /** Є колонка GENERATED ALWAYS AS IDENTITY — вставка з OVERRIDING SYSTEM VALUE. */
  identityAlways: boolean;
  /** Зовнішній ключ на саму себе — рядки вставляються одним запитом (через тимчасову таблицю). */
  selfReferencing: boolean;
  /** Таблиці, на які посилається ця (без неї самої). */
  parents: string[];
}

export interface BackupSequenceInfo {
  table: string;
  column: string;
  /** Ім'я послідовності для SQL (regclass::text — у лапках, коли потрібно). */
  sequence: string;
}

export interface BackupCatalog {
  tables: BackupTableInfo[];
  sequences: BackupSequenceInfo[];
  /** Таблиці, що не ввійшли в порядок через цикл зовнішніх ключів між різними таблицями (зараз таких немає). */
  cyclic: string[];
  /** Зовнішні ключі між таблицями копії й таблицями поза нею (зараз таких немає; відновлення тоді неможливе). */
  externalReferences: string[];
}

export interface MigrationInfo {
  idx: number;
  tag: string;
  hash: string;
}

type Row = Record<string, unknown>;

export function rowsOf(result: unknown): Row[] {
  if (Array.isArray(result)) return result as Row[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as Row[]) : [];
}

/** Ідентифікатор SQL у лапках. */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Рядковий літерал SQL. */
export function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Повна назва таблиці схеми public для SQL. */
export function tableRef(name: string): string {
  return `public.${quoteIdent(name)}`;
}

/** Порядок за зовнішніми ключами (алгоритм Кана, рівні — за назвою); посилання на себе не враховуються. */
export function orderByForeignKeys(names: readonly string[], parentsOf: ReadonlyMap<string, readonly string[]>): { order: string[]; cyclic: string[] } {
  const remaining = new Set(names);
  const order: string[] = [];
  for (;;) {
    const ready = [...remaining]
      .filter((t) => (parentsOf.get(t) ?? []).every((p) => p === t || !remaining.has(p)))
      .sort();
    if (ready.length === 0) break;
    // По одній: найменша назва серед готових (стабільний порядок незалежно від порядку рядків каталогу).
    const next = ready[0]!;
    order.push(next);
    remaining.delete(next);
  }
  return { order, cyclic: [...remaining].sort() };
}

/** Опис таблиць схеми public, що входять у копію (усі, крім BACKUP_EXCLUDED_TABLES). */
export async function loadBackupCatalog(db: DbOrTx): Promise<BackupCatalog> {
  const tableRows = rowsOf(
    await db.execute(sql`
      select c.relname::text as name
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not c.relispartition`),
  );
  const excluded = new Set(BACKUP_EXCLUDED_TABLES);
  const names = tableRows.map((r) => String(r.name)).filter((n) => !excluded.has(n));
  const included = new Set(names);

  const columnRows = rowsOf(
    await db.execute(sql`
      select c.relname::text as tbl, a.attname::text as name, a.attnum::int as num,
             case when a.atttypid = 'jsonb'::regtype then 'jsonb' when a.atttypid = 'json'::regtype then 'json' else '' end as json,
             (a.attgenerated <> '') as generated, (a.attidentity = 'a') as identity_always
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
      order by c.relname, a.attnum`),
  );
  const pkRows = rowsOf(
    await db.execute(sql`
      select c.relname::text as tbl, a.attname::text as name, k.ord::int as ord, (a.attcollation <> 0) as collatable
      from pg_constraint con
      join pg_class c on c.oid = con.conrelid join pg_namespace n on n.oid = c.relnamespace
      cross join lateral unnest(con.conkey) with ordinality as k(attnum, ord)
      join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
      where con.contype = 'p' and n.nspname = 'public'
      order by c.relname, k.ord`),
  );
  const fkRows = rowsOf(
    await db.execute(sql`
      select c.relname::text as child, pc.relname::text as parent, pn.nspname::text as parent_schema
      from pg_constraint con
      join pg_class c on c.oid = con.conrelid join pg_namespace n on n.oid = c.relnamespace
      join pg_class pc on pc.oid = con.confrelid join pg_namespace pn on pn.oid = pc.relnamespace
      where con.contype = 'f' and (n.nspname = 'public' or pn.nspname = 'public')`),
  );
  const seqRows = rowsOf(
    await db.execute(sql`
      select s.oid::regclass::text as seq, c.relname::text as tbl, a.attname::text as col
      from pg_class s
      join pg_depend d on d.objid = s.oid and d.classid = 'pg_class'::regclass and d.refclassid = 'pg_class'::regclass
        and d.deptype in ('a', 'i')
      join pg_class c on c.oid = d.refobjid join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attnum = d.refobjsubid
      where s.relkind = 'S' and n.nspname = 'public'
      order by c.relname, a.attname`),
  );

  const columns = new Map<string, BackupColumnInfo[]>();
  const identityAlways = new Set<string>();
  for (const r of columnRows) {
    const tbl = String(r.tbl);
    if (!included.has(tbl)) continue;
    const json = r.json === "jsonb" || r.json === "json" ? (r.json as "json" | "jsonb") : null;
    const list = columns.get(tbl) ?? [];
    list.push({ name: String(r.name), json, generated: r.generated === true });
    columns.set(tbl, list);
    if (r.identity_always === true) identityAlways.add(tbl);
  }
  const primaryKey = new Map<string, Array<{ name: string; collatable: boolean }>>();
  for (const r of pkRows) {
    const tbl = String(r.tbl);
    if (!included.has(tbl)) continue;
    const list = primaryKey.get(tbl) ?? [];
    list.push({ name: String(r.name), collatable: r.collatable === true });
    primaryKey.set(tbl, list);
  }
  const parents = new Map<string, string[]>();
  const selfRef = new Set<string>();
  const externalReferences: string[] = [];
  for (const r of fkRows) {
    const child = String(r.child);
    const parent = String(r.parent);
    const parentPublic = r.parent_schema === "public";
    const childIn = included.has(child);
    const parentIn = parentPublic && included.has(parent);
    if (childIn !== parentIn) {
      externalReferences.push(`${child}->${parentPublic ? parent : `${String(r.parent_schema)}.${parent}`}`);
      continue;
    }
    if (!childIn) continue;
    if (child === parent) {
      selfRef.add(child);
      continue;
    }
    const list = parents.get(child) ?? [];
    if (!list.includes(parent)) list.push(parent);
    parents.set(child, list);
  }
  const { order, cyclic } = orderByForeignKeys(names, parents);
  const tables: BackupTableInfo[] = [...order, ...cyclic].map((name) => ({
    name,
    columns: columns.get(name) ?? [],
    primaryKey: primaryKey.get(name) ?? [],
    identityAlways: identityAlways.has(name),
    selfReferencing: selfRef.has(name),
    parents: (parents.get(name) ?? []).slice().sort(),
  }));
  const sequences: BackupSequenceInfo[] = seqRows
    .filter((r) => included.has(String(r.tbl)))
    .map((r) => ({ table: String(r.tbl), column: String(r.col), sequence: String(r.seq) }));
  return { tables, sequences, cyclic, externalReferences: externalReferences.sort() };
}

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

let journalCache: { file: string; mtimeMs: number; entries: JournalEntry[] } | null = null;

function readJournal(): JournalEntry[] {
  const file = path.join(MIGRATIONS_FOLDER, "meta", "_journal.json");
  try {
    const stat = fs.statSync(file);
    if (journalCache && journalCache.file === file && journalCache.mtimeMs === stat.mtimeMs) return journalCache.entries;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { entries?: unknown };
    const entries = (Array.isArray(parsed.entries) ? parsed.entries : [])
      .map((e) => e as Partial<JournalEntry>)
      .filter((e): e is JournalEntry => typeof e.idx === "number" && typeof e.when === "number" && typeof e.tag === "string");
    journalCache = { file, mtimeMs: stat.mtimeMs, entries };
    return entries;
  } catch {
    return [];
  }
}

/**
 * Остання застосована міграція Drizzle: хеш (SHA-256 SQL-файла) і час із drizzle.__drizzle_migrations, номер і тег —
 * за журналом міграцій (drizzle/meta/_journal.json, поле when = created_at). Без журналу — номер за кількістю рядків.
 */
export async function currentMigration(db: DbOrTx): Promise<MigrationInfo | null> {
  // Спершу перевірка наявності (помилка запиту в транзакції перервала б усю транзакцію).
  const [exists] = rowsOf(await db.execute(sql`select to_regclass('drizzle.__drizzle_migrations') is not null as ok`));
  if (exists?.ok !== true) return null;
  const rows = rowsOf(
    await db.execute(sql`select hash::text as hash, created_at::text as created_at from drizzle.__drizzle_migrations order by created_at asc, id asc`),
  );
  const last = rows[rows.length - 1];
  if (!last) return null;
  const hash = String(last.hash);
  const when = Number(last.created_at);
  const entry = readJournal().find((e) => e.when === when);
  return { idx: entry?.idx ?? rows.length - 1, tag: entry?.tag ?? "unknown", hash };
}
