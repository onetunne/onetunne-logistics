/**
 * Міграція 0016 (пріоритети власника: комплектація в Telegram, центр проблем, сповіщення власнику):
 * - остання міграція — 0016 після 0015; лише додає (нова таблиця issue_events, нові колонки issues / order_packing,
 *   розширені переліки видів черги й джерел курсора) — наявні дані не змінюються;
 * - застосовується поверх наявної бази з даними (рядок issues і order_packing до міграції лишається; нові колонки —
 *   значення за замовчуванням), повторний запуск нічого не робить;
 * - CHECK-обмеження: пріоритет 0–3, рівень 0–9, тип події історії, довжина примітки; нові види черги й джерела курсора.
 * PGlite завжди; PostgreSQL 16 — з TEST_DATABASE_URL.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "~/db/migrate.server";

interface Exec {
  run(query: string): Promise<Array<Record<string, unknown>>>;
  migrate(folder: string): Promise<void>;
  close(): Promise<void>;
}

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

type Entry = { idx: number; tag: string; when: number };
const journalEntries = (): Entry[] =>
  (JSON.parse(fs.readFileSync(path.join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as { entries: Entry[] }).entries;

function folderBefore(before: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ot-mig16-"));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, "meta"));
  const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as { entries: Entry[] };
  const idx = journal.entries.findIndex((e) => e.tag.startsWith(before));
  expect(idx, `${before} in the journal`).toBeGreaterThan(0);
  const kept = { ...journal, entries: journal.entries.slice(0, idx) };
  fs.writeFileSync(path.join(dir, "meta", "_journal.json"), JSON.stringify(kept, null, 2));
  for (const e of kept.entries) fs.copyFileSync(path.join(MIGRATIONS_FOLDER, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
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
  const name = `ot_mig16_${process.pid}_${Date.now()}`;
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

async function sqlState(x: Exec, q: string): Promise<string | null> {
  try {
    await x.run(q);
    return null;
  } catch (e) {
    return String((e as { code?: unknown }).code ?? "unknown");
  }
}

const ORDER = "00000000-0000-4000-8000-0000000016a1";
const ISSUE = "00000000-0000-4000-8000-0000000016b1";

async function scenario(x: Exec): Promise<void> {
  await x.migrate(folderBefore("0016_"));
  // Дані до міграції: замовлення, відкрита проблема й пакування — мають пережити міграцію без змін.
  await x.run(
    `insert into orders (id, source, order_number, status, currency, subtotal, total) values ('${ORDER}', 'demo', '#1601', 'paid', 'EUR', '10.00', '10.00')`,
  );
  await x.run(
    `insert into issues (id, order_id, code, severity, status, fingerprint) values ('${ISSUE}', '${ORDER}', 'PHONE_MISSING', 'error', 'open', 'fp-16')`,
  );
  await x.migrate(MIGRATIONS_FOLDER);
  await x.migrate(MIGRATIONS_FOLDER); // повторний запуск — нічого

  const issue = (await x.run(`select code, status, priority, level, last_seen_at, notified_at, notified_level from issues where id = '${ISSUE}'`))[0];
  expect(issue).toEqual({ code: "PHONE_MISSING", status: "open", priority: 1, level: 0, last_seen_at: null, notified_at: null, notified_level: null });
  expect((await x.run(`select order_number from orders where id = '${ORDER}'`))[0]).toEqual({ order_number: "#1601" });

  // Пріоритет 0–3, рівень 0–9.
  expect(await sqlState(x, `update issues set priority = 3, level = 9 where id = '${ISSUE}'`)).toBeNull();
  expect(await sqlState(x, `update issues set priority = 4 where id = '${ISSUE}'`)).toBe("23514");
  expect(await sqlState(x, `update issues set level = 10 where id = '${ISSUE}'`)).toBe("23514");

  // Історія проблеми: тип зі списку, примітка ≤ 500, каскадне видалення разом із проблемою.
  const ev = (type: string, note = "null") =>
    `insert into issue_events (issue_id, order_id, type, actor_id, note) values ('${ISSUE}', '${ORDER}', '${type}', 'shopify:1', ${note})`;
  expect(await sqlState(x, ev("opened"))).toBeNull();
  expect(await sqlState(x, ev("comment", `'${"я".repeat(500)}'`))).toBeNull();
  expect(await sqlState(x, ev("comment", `'${"я".repeat(501)}'`))).toBe("23514");
  expect(await sqlState(x, ev("deleted"))).toBe("23514");

  // Нові види черги й джерела курсора.
  for (const source of ["picking", "monitoring"]) {
    expect(await sqlState(x, `insert into messenger_cursors (source, cursor_at) values ('${source}', now())`), source).toBeNull();
  }
  expect(await sqlState(x, `insert into messenger_cursors (source, cursor_at) values ('nope', now())`)).toBe("23514");

  // Пакування: хто й коли зібрав (колонки без значень за замовчуванням — null для наявних рядків).
  const cols = await x.run(
    `select column_name from information_schema.columns where table_name = 'order_packing' and column_name in ('picked_by', 'picked_by_name', 'picked_at') order by column_name`,
  );
  expect(cols.map((c) => c.column_name)).toEqual(["picked_at", "picked_by", "picked_by_name"]);

  await x.run(`delete from issues where id = '${ISSUE}'`);
  expect((await x.run(`select count(*)::int as c from issue_events`))[0]).toEqual({ c: 0 });
}

describe("migration 0016 (owner priorities): files", () => {
  it("0016_ops_priorities follows 0015 and only adds (no drops of data or columns)", () => {
    const entries = journalEntries();
    // Не «остання» міграція: після 0016 з'являються нові (0017 — стабілізація перед запуском).
    const i16 = entries.findIndex((e) => e.tag === "0016_ops_priorities");
    const e16 = entries[i16]!;
    const e15 = entries[i16 - 1]!;
    expect(e16).toMatchObject({ idx: 16, tag: "0016_ops_priorities" });
    expect(e15.tag).toBe("0015_stage8_messenger");
    expect(e16.when).toBeGreaterThan(e15.when);
    const sql = fs.readFileSync(path.join(MIGRATIONS_FOLDER, `${e16.tag}.sql`), "utf8");
    const statements = sql
      .split("--> statement-breakpoint")
      .map((st) => st.trim())
      .filter(Boolean);
    expect(statements.filter((st) => /^(DROP|TRUNCATE|DELETE|UPDATE)\b|DROP COLUMN|DROP TABLE/i.test(st))).toEqual([]);
    // Єдині DROP — перевизначення двох CHECK-обмежень із ширшими переліками.
    expect(sql.match(/DROP CONSTRAINT "[a-z_]+"/g)).toEqual(['DROP CONSTRAINT "messenger_cursors_source_chk"', 'DROP CONSTRAINT "messenger_outbox_kind_chk"']);
  });
});

describe("migration 0016 (owner priorities): PGlite", () => {
  it("applies over existing data, is idempotent and enforces the new contract", async () => {
    const x = await pgliteExec();
    try {
      await scenario(x);
    } finally {
      await x.close();
    }
  }, 120_000);
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("migration 0016 (owner priorities): PostgreSQL", () => {
  it("applies over existing data, is idempotent and enforces the new contract", async () => {
    const x = await pgExec(process.env.TEST_DATABASE_URL!);
    try {
      await scenario(x);
    } finally {
      await x.close();
    }
  }, 120_000);
});
