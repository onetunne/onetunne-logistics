/**
 * Етап 7 (S7-0): міграція 0014 (command_journal, bulk_operations, bulk_operation_items) — docs/stage7-design.md §7, §9.
 * - застосовується після 0000–0013 на базі з даними етапу 6, не змінює наявні рядки; повторний запуск нічого не робить;
 * - CHECK-обмеження й індекси працюють як контракт: один queued/running кожного виду, кінцевий стан ⇔ finished_at,
 *   підтвердження/старт, error_code лише для failed, ≤ 500 елементів, унікальні (операція, замовлення) і (операція, seq),
 *   результат ⇔ не pending, каскади й set null; журнал — актор і роль разом, коди, SHA-256;
 * - drizzle-kit check — без зауважень; generate на копії міграцій — без змін (а без 0014 — зміни є: контроль чутливості).
 * PGlite завжди; PostgreSQL 16 — з TEST_DATABASE_URL.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "~/db/migrate.server";
import { BULK_ACTIVE_STATUSES, BULK_ITEM_STATUSES, BULK_KINDS, BULK_STATUSES, BULK_TERMINAL_STATUSES, JOURNAL_OUTCOMES, COMMAND_CHANNELS } from "~/modules/commands/types";
import { BULK_MAX_ITEMS } from "~/modules/commands/limits";

interface Exec {
  run(query: string): Promise<Array<Record<string, unknown>>>;
  migrate(folder: string): Promise<void>;
  close(): Promise<void>;
}

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function journalEntries(folder = MIGRATIONS_FOLDER): Array<{ idx: number; tag: string; when: number }> {
  return (JSON.parse(fs.readFileSync(path.join(folder, "meta", "_journal.json"), "utf8")) as { entries: Array<{ idx: number; tag: string; when: number }> }).entries;
}

/** Копія міграцій ДО міграції з префіксом `before` (журнал і знімки без неї). */
function folderBefore(before: string, opts: { withSnapshots?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ot-mig7-"));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, "meta"));
  const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as { entries: Array<{ idx: number; tag: string }> };
  const idx = journal.entries.findIndex((e) => e.tag.startsWith(before));
  expect(idx, `${before} in the journal`).toBeGreaterThan(0);
  const kept = { ...journal, entries: journal.entries.slice(0, idx) };
  fs.writeFileSync(path.join(dir, "meta", "_journal.json"), JSON.stringify(kept, null, 2));
  for (const e of kept.entries) {
    fs.copyFileSync(path.join(MIGRATIONS_FOLDER, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
    if (opts.withSnapshots) {
      const snap = `${String(e.idx).padStart(4, "0")}_snapshot.json`;
      fs.copyFileSync(path.join(MIGRATIONS_FOLDER, "meta", snap), path.join(dir, "meta", snap));
    }
  }
  return dir;
}

async function pgliteExec(): Promise<Exec> {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const client = new PGlite();
  const db = drizzle(client);
  return {
    run: async (q) => (await client.query<Record<string, unknown>>(q)).rows,
    migrate: (folder) => migrate(db, { migrationsFolder: folder }),
    close: () => client.close(),
  };
}

async function pgExec(adminUrl: string): Promise<Exec> {
  const { Client, Pool } = await import("pg");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { migrate } = await import("drizzle-orm/node-postgres/migrator");
  const name = `ot_mig7_${process.pid}_${Date.now()}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: url.toString(), max: 2 });
  const db = drizzle(pool);
  return {
    run: async (q) => (await pool.query(q)).rows as Array<Record<string, unknown>>,
    migrate: (folder) => migrate(db, { migrationsFolder: folder }),
    close: async () => {
      await pool.end();
      const c = new Client({ connectionString: adminUrl });
      await c.connect();
      await c.query(`drop database if exists ${name}`);
      await c.end();
    },
  };
}

/** Код помилки PostgreSQL (23514 — CHECK, 23505 — унікальність, 23502 — NOT NULL, 23503 — FK). */
async function sqlState(x: Exec, q: string): Promise<string | null> {
  try {
    await x.run(q);
    return null;
  } catch (e) {
    return String((e as { code?: unknown }).code ?? "unknown");
  }
}

const ID = {
  order1: "00000000-0000-4000-8000-000000000071",
  order2: "00000000-0000-4000-8000-000000000072",
  ship1: "00000000-0000-4000-8000-000000000073",
  op1: "00000000-0000-4000-8000-0000000000a1",
  op2: "00000000-0000-4000-8000-0000000000a2",
  op3: "00000000-0000-4000-8000-0000000000a3",
  op4: "00000000-0000-4000-8000-0000000000a4",
  op5: "00000000-0000-4000-8000-0000000000a5",
};
const SHA = "a".repeat(64);
const SHA_B = "0123456789abcdef".repeat(4);

const insertOp = (id: string, fields: Record<string, string>) => {
  const base: Record<string, string> = {
    id: `'${id}'`,
    kind: "'waybills.create'",
    status: "'previewed'",
    actor_id: "'demo-owner'",
    actor_role: "'owner'",
    ids_sha256: `'${SHA}'`,
    item_count: "2",
    created_at: "'2026-12-02T10:00:00Z'",
    expires_at: "'2026-12-02T10:15:00Z'",
    ...fields,
  };
  return `insert into bulk_operations (${Object.keys(base).join(", ")}) values (${Object.values(base).join(", ")})`;
};

const insertJournal = (fields: Record<string, string>) => {
  const base: Record<string, string> = { channel: "'sidekick'", tool: "'ot_stock'", actor_id: "'shopify:1'", actor_role: "'staff'", outcome: "'ok'", duration_ms: "12", ...fields };
  return `insert into command_journal (${Object.keys(base).join(", ")}) values (${Object.values(base).join(", ")})`;
};

async function migrationScenario(x: Exec): Promise<void> {
  // 1) Етап 6 (0000–0013) з даними → 0014: наявні рядки не змінюються, нові таблиці порожні.
  await x.migrate(folderBefore("0014_"));
  await x.run(`insert into orders (id, source, order_number, currency, subtotal, total) values ('${ID.order1}', 'demo', '#7001', 'EUR', '25.00', '25.00'), ('${ID.order2}', 'demo', '#7002', 'EUR', '30.00', '30.00')`);
  await x.run(
    `insert into shipments (id, order_id, carrier_code, mode, status, carrier_reference, created_by) values ('${ID.ship1}', '${ID.order1}', 'sandbox', 'test', 'created', 'OT-7001-1-abcd', 'test')`,
  );
  const before = await x.run(`select id, order_number, version, updated_at::text as u from orders order by order_number`);
  await x.migrate(MIGRATIONS_FOLDER);
  expect(await x.run(`select id, order_number, version, updated_at::text as u from orders order by order_number`)).toEqual(before);
  for (const t of ["command_journal", "bulk_operations", "bulk_operation_items"]) {
    expect(await x.run(`select count(*)::int as c from ${t}`), t).toEqual([{ c: 0 }]);
  }
  // Повторний запуск — нічого не змінює.
  await x.migrate(MIGRATIONS_FOLDER);
  const applied = await x.run(`select count(*)::int as c from drizzle.__drizzle_migrations`);
  expect(applied).toEqual([{ c: journalEntries().length }]);

  // 2) command_journal.
  expect(await sqlState(x, insertJournal({}))).toBeNull();
  expect(await sqlState(x, insertJournal({ actor_id: "null", actor_role: "null", outcome: "'origin_denied'", tool: "'unknown'" }))).toBeNull();
  expect(await sqlState(x, insertJournal({ input_sha256: `'${SHA_B}'`, response_chars: "740", operation_id: `'${ID.op1}'` }))).toBeNull();
  for (const o of JOURNAL_OUTCOMES) expect(await sqlState(x, insertJournal({ outcome: `'${o}'` })), o).toBeNull();
  for (const c of COMMAND_CHANNELS) expect(await sqlState(x, insertJournal({ channel: `'${c}'` })), c).toBeNull();
  expect(await sqlState(x, insertJournal({ actor_role: "null" }))).toBe("23514"); // актор без ролі
  expect(await sqlState(x, insertJournal({ actor_id: "null" }))).toBe("23514"); // роль без актора
  expect(await sqlState(x, insertJournal({ actor_role: "'admin'" }))).toBe("23514");
  expect(await sqlState(x, insertJournal({ outcome: "'maybe'" }))).toBe("23514");
  expect(await sqlState(x, insertJournal({ channel: "'email'" }))).toBe("23514");
  expect(await sqlState(x, insertJournal({ tool: "'Ot Stock; drop'" }))).toBe("23514"); // сирий текст запиту — ні
  expect(await sqlState(x, insertJournal({ tool: `'${"a".repeat(65)}'` }))).toBe("23514");
  expect(await sqlState(x, insertJournal({ duration_ms: "-1" }))).toBe("23514");
  expect(await sqlState(x, insertJournal({ response_chars: "-5" }))).toBe("23514");
  expect(await sqlState(x, insertJournal({ input_sha256: `'${"A".repeat(64)}'` }))).toBe("23514");
  expect(await sqlState(x, insertJournal({ input_sha256: `'${"g".repeat(64)}'` }))).toBe("23514");
  const journalCols = (await x.run(`select column_name from information_schema.columns where table_name = 'command_journal' order by ordinal_position`)).map((r) => r.column_name);
  expect(journalCols).toEqual(["id", "at", "channel", "tool", "actor_id", "actor_role", "outcome", "duration_ms", "response_chars", "input_sha256", "operation_id"]);

  // 3) bulk_operations: переліки й узгодженість стану.
  for (const k of BULK_KINDS) expect(await sqlState(x, insertOp(crypto.randomUUID(), { kind: `'${k}'` })), k).toBeNull();
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { kind: "'documents.print'" }))).toBe("23514"); // синхронний вид — без рядка
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { status: "'paused'" }))).toBe("23514");
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { actor_role: "'system'" }))).toBe("23514");
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { item_count: "0" }))).toBe("23514");
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { item_count: String(BULK_MAX_ITEMS + 1) }))).toBe("23514");
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { item_count: String(BULK_MAX_ITEMS) }))).toBeNull();
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { expires_at: "'2026-12-02T10:00:00Z'" }))).toBe("23514");
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { ids_sha256: `'${"z".repeat(64)}'` }))).toBe("23514");
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { version: "0" }))).toBe("23514");
  // Кінцевий стан ⇔ finished_at.
  for (const s of BULK_STATUSES) {
    const terminal = (BULK_TERMINAL_STATUSES as readonly string[]).includes(s);
    const fields: Record<string, string> = { kind: "'orders.resync'", status: `'${s}'`, confirmed_at: "'2026-12-02T10:01:00Z'", started_at: "'2026-12-02T10:02:00Z'" };
    if (s === "failed") fields.error_code = "'actor_forbidden'";
    // Активні стани — інший вид кожного разу не потрібен: queued і running того самого виду конфліктують (перевірено нижче).
    if ((BULK_ACTIVE_STATUSES as readonly string[]).includes(s)) fields.kind = s === "queued" ? "'orders.revalidate'" : "'shipments.refresh_tracking'";
    expect(await sqlState(x, insertOp(crypto.randomUUID(), { ...fields, ...(terminal ? { finished_at: "'2026-12-02T10:05:00Z'" } : {}) })), `${s} consistent`).toBeNull();
    expect(
      await sqlState(x, insertOp(crypto.randomUUID(), { ...fields, kind: "'orders.resync'", ...(terminal ? {} : { finished_at: "'2026-12-02T10:05:00Z'" }) })),
      `${s} inconsistent finished_at`,
    ).toBe("23514");
  }
  // Підтвердження й старт.
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { kind: "'orders.resync'", status: "'completed'", started_at: "'2026-12-02T10:02:00Z'", finished_at: "'2026-12-02T10:05:00Z'" }))).toBe("23514");
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { kind: "'orders.resync'", status: "'completed'", confirmed_at: "'2026-12-02T10:01:00Z'", finished_at: "'2026-12-02T10:05:00Z'" }))).toBe("23514");
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { kind: "'orders.resync'", status: "'cancelled'", finished_at: "'2026-12-02T10:05:00Z'" }))).toBeNull(); // скасовано до підтвердження
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { kind: "'orders.resync'", status: "'expired'", finished_at: "'2026-12-02T10:16:00Z'" }))).toBeNull();
  // error_code — лише failed і лише код.
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { error_code: "'actor_forbidden'" }))).toBe("23514");
  expect(await sqlState(x, insertOp(crypto.randomUUID(), { kind: "'orders.resync'", status: "'failed'", confirmed_at: "now()", finished_at: "now()", error_code: "'Помилка SQL: select'" }))).toBe("23514");

  // 4) Не більше однієї queued/running кожного виду (переглядів — скільки завгодно).
  await x.run(`delete from bulk_operations`);
  expect(await sqlState(x, insertOp(ID.op1, {}))).toBeNull();
  expect(await sqlState(x, insertOp(ID.op2, {}))).toBeNull(); // другий перегляд того самого виду
  expect(await sqlState(x, `update bulk_operations set status = 'queued', confirmed_at = now(), version = version + 1 where id = '${ID.op1}' and status = 'previewed' and version = 1`)).toBeNull();
  expect(await sqlState(x, `update bulk_operations set status = 'queued', confirmed_at = now(), version = version + 1 where id = '${ID.op2}'`)).toBe("23505");
  expect(await sqlState(x, insertOp(ID.op3, { status: "'running'", confirmed_at: "now()", started_at: "now()" }))).toBe("23505");
  expect(await sqlState(x, insertOp(ID.op3, { kind: "'orders.revalidate'", status: "'running'", confirmed_at: "now()", started_at: "now()" }))).toBeNull(); // інший вид
  await x.run(`update bulk_operations set status = 'running', started_at = now(), version = version + 1 where id = '${ID.op1}' and status = 'queued'`);
  expect(await sqlState(x, `update bulk_operations set status = 'queued', confirmed_at = now() where id = '${ID.op2}'`)).toBe("23505");
  await x.run(`update bulk_operations set status = 'completed', finished_at = now(), version = version + 1 where id = '${ID.op1}' and status = 'running'`);
  expect(await sqlState(x, `update bulk_operations set status = 'queued', confirmed_at = now(), version = version + 1 where id = '${ID.op2}' and status = 'previewed'`)).toBeNull();

  // 5) bulk_operation_items.
  await x.run(insertOp(ID.op4, { kind: "'orders.resync'" }));
  const item = (op: string, order: string, seq: number, extra: Record<string, string> = {}) => {
    const f: Record<string, string> = { operation_id: `'${op}'`, order_id: `'${order}'`, seq: String(seq), ...extra };
    return `insert into bulk_operation_items (${Object.keys(f).join(", ")}) values (${Object.values(f).join(", ")})`;
  };
  expect(await sqlState(x, item(ID.op4, ID.order1, 1))).toBeNull();
  expect((await x.run(`select status, result_code from bulk_operation_items where operation_id = '${ID.op4}'`))[0]).toEqual({ status: "pending", result_code: null });
  expect(await sqlState(x, item(ID.op4, ID.order1, 2))).toBe("23505"); // те саме замовлення двічі
  expect(await sqlState(x, item(ID.op4, ID.order2, 1))).toBe("23505"); // той самий seq
  expect(await sqlState(x, item(ID.op4, ID.order2, 0))).toBe("23514");
  expect(await sqlState(x, item(ID.op4, ID.order2, BULK_MAX_ITEMS + 1))).toBe("23514");
  expect(await sqlState(x, item(ID.op4, ID.order2, 2, { status: "'done'" }))).toBe("23514"); // результат без коду
  expect(await sqlState(x, item(ID.op4, ID.order2, 2, { result_code: "'created'" }))).toBe("23514"); // pending з кодом
  expect(await sqlState(x, item(ID.op4, ID.order2, 2, { status: "'retrying'", result_code: "'x'" }))).toBe("23514");
  expect(await sqlState(x, item(ID.op4, ID.order2, 2, { status: "'skipped'", result_code: "'Адреса: вул. Хрещатик'" }))).toBe("23514");
  for (const [i, s] of BULK_ITEM_STATUSES.filter((v) => v !== "pending").entries()) {
    const op = crypto.randomUUID();
    await x.run(insertOp(op, { kind: "'orders.resync'" }));
    expect(await sqlState(x, item(op, ID.order2, i + 1, { status: `'${s}'`, result_code: "'blocked.validation'" })), s).toBeNull();
  }
  expect(await sqlState(x, item(ID.op4, ID.order2, 2, { status: "'done'", result_code: "'created'", shipment_id: `'${ID.ship1}'` }))).toBeNull();
  expect(await sqlState(x, item(ID.op4, "00000000-0000-4000-8000-0000000000ff", 3))).toBe("23503"); // невідоме замовлення
  // CAS елемента: pending → done лише раз.
  const first = await x.run(`update bulk_operation_items set status = 'done', result_code = 'created', updated_at = now() where operation_id = '${ID.op4}' and order_id = '${ID.order1}' and status = 'pending' returning seq`);
  const second = await x.run(`update bulk_operation_items set status = 'done', result_code = 'created', updated_at = now() where operation_id = '${ID.op4}' and order_id = '${ID.order1}' and status = 'pending' returning seq`);
  expect([first.length, second.length]).toEqual([1, 0]);
  // Каскади: видалення відправлення → shipment_id null; замовлення → його елементи; операції → усі її елементи.
  await x.run(`delete from shipments where id = '${ID.ship1}'`);
  expect(await x.run(`select shipment_id from bulk_operation_items where operation_id = '${ID.op4}' and order_id = '${ID.order2}'`)).toEqual([{ shipment_id: null }]);
  await x.run(`delete from orders where id = '${ID.order1}'`);
  expect(await x.run(`select count(*)::int as c from bulk_operation_items where order_id = '${ID.order1}'`)).toEqual([{ c: 0 }]);
  await x.run(insertOp(ID.op5, { kind: "'orders.resync'" }));
  await x.run(item(ID.op5, ID.order2, 1));
  await x.run(`delete from bulk_operations where id = '${ID.op5}'`);
  expect(await x.run(`select count(*)::int as c from bulk_operation_items where operation_id = '${ID.op5}'`)).toEqual([{ c: 0 }]);

  // 6) Індекси за контрактом.
  const indexes = (await x.run(`select indexname from pg_indexes where tablename in ('command_journal', 'bulk_operations', 'bulk_operation_items') order by indexname`)).map((r) => r.indexname);
  expect(indexes).toEqual(
    expect.arrayContaining([
      "command_journal_at_idx",
      "command_journal_actor_idx",
      "command_journal_tool_idx",
      "bulk_operations_one_active_per_kind_uq",
      "bulk_operations_actor_idx",
      "bulk_operations_status_idx",
      "bulk_operations_created_idx",
      "bulk_operation_items_pk",
      "bulk_operation_items_seq_uq",
      "bulk_operation_items_next_idx",
      "bulk_operation_items_order_idx",
    ]),
  );
  const [partial] = await x.run(`select indexdef from pg_indexes where indexname = 'bulk_operations_one_active_per_kind_uq'`);
  expect(String(partial?.indexdef)).toMatch(/UNIQUE INDEX .* \(kind\) WHERE \(status = ANY \(ARRAY\['queued'::text, 'running'::text\]\)\)/);
}

describe("migration 0014 (stage 7): PGlite", () => {
  it("applies after stage 6 with data, is idempotent, and enforces the journal / bulk-operation contract", async () => {
    const x = await pgliteExec();
    try {
      await migrationScenario(x);
    } finally {
      await x.close();
    }
  }, 120_000);
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("migration 0014 (stage 7): PostgreSQL", () => {
  it("applies after stage 6 with data, is idempotent, and enforces the journal / bulk-operation contract", async () => {
    const x = await pgExec(process.env.TEST_DATABASE_URL!);
    try {
      await migrationScenario(x);
    } finally {
      await x.close();
    }
  }, 120_000);
});

describe("drizzle-kit: schema and migrations agree", () => {
  const run = (args: string[]) =>
    execFileSync(process.execPath, [path.resolve("node_modules/drizzle-kit/bin.cjs"), ...args], { cwd: path.resolve("."), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  /** Тимчасова конфігурація drizzle-kit з копією міграцій (шлях out — відносно кореня репозиторію). */
  function configFor(folder: string): string {
    const cfg = path.join(path.dirname(folder), `drizzle.config.${path.basename(folder)}.json`);
    fs.writeFileSync(cfg, JSON.stringify({ dialect: "postgresql", schema: "./app/db/schema.ts", out: path.relative(path.resolve("."), folder) }));
    return cfg;
  }

  function copyAll(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ot-kit7-"));
    tmpDirs.push(dir);
    fs.cpSync(MIGRATIONS_FOLDER, path.join(dir, "drizzle"), { recursive: true });
    return path.join(dir, "drizzle");
  }

  // Етап 8 додав 0015 після 0014 — тест шукає 0014 за назвою (раніше «остання»); 0015 перевіряє tests/stage8/migration.test.ts.
  it("migration 0014_stage7_sidekick follows 0013 and only creates the stage-7 tables (no change to older tables)", () => {
    const entries = journalEntries();
    const i14 = entries.findIndex((e) => e.tag === "0014_stage7_sidekick");
    const e14 = entries[i14]!;
    const e13 = entries[i14 - 1]!;
    expect(e14).toMatchObject({ idx: 14, tag: "0014_stage7_sidekick" });
    expect(e13.tag).toBe("0013_stage6_refund_restock_quantities");
    expect(e14.when).toBeGreaterThan(e13.when);
    expect(fs.existsSync(path.join(MIGRATIONS_FOLDER, "meta", "0014_snapshot.json"))).toBe(true);
    const statements = fs
      .readFileSync(path.join(MIGRATIONS_FOLDER, `${e14.tag}.sql`), "utf8")
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    const STAGE7 = /^(CREATE TABLE "(command_journal|bulk_operations|bulk_operation_items)"|CREATE (UNIQUE )?INDEX "[a-z_]+" ON "(command_journal|bulk_operations|bulk_operation_items)"|ALTER TABLE "bulk_operation_items" ADD CONSTRAINT "bulk_operation_items_[a-z_]+_fk" FOREIGN KEY)/;
    expect(statements.filter((s) => !STAGE7.test(s))).toEqual([]);
    expect(statements.filter((s) => s.startsWith("CREATE TABLE"))).toHaveLength(3);
  });

  it("drizzle-kit check is clean and generate finds no schema changes", () => {
    expect(run(["check"])).toMatch(/Everything's fine/);
    const folder = copyAll();
    const files = fs.readdirSync(folder).sort();
    const out = run(["generate", "--config", configFor(folder)]);
    expect(out).toMatch(/No schema changes/);
    expect(fs.readdirSync(folder).sort()).toEqual(files);
  }, 120_000);

  it("control: without 0014 the same generate DOES produce a migration with the stage-7 tables", () => {
    const folder = path.join(folderBefore("0014_", { withSnapshots: true }));
    const out = run(["generate", "--config", configFor(folder), "--name", "control"]);
    expect(out).not.toMatch(/No schema changes/);
    const created = fs.readdirSync(folder).filter((f) => f.endsWith("_control.sql"));
    expect(created).toHaveLength(1);
    const sql = fs.readFileSync(path.join(folder, created[0]!), "utf8");
    for (const t of ["command_journal", "bulk_operations", "bulk_operation_items", "bulk_operations_one_active_per_kind_uq"]) expect(sql).toContain(t);
  }, 120_000);
});
