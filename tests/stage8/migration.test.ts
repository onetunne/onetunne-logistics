/**
 * Етап 8 (S8-0): міграція 0015 (таблиці messenger_*) — docs/stage8-design.md §4.
 * - міграція 0015 — після 0014; створює лише таблиці бота (старі таблиці не змінює);
 * - застосовується після 0000–0014, повторний запуск нічого не робить;
 * - CHECK-обмеження й індекси працюють як контракт: формат actor_id і адреси чату, одна активна прив'язка на чат і на
 *   користувача, один чинний код, дедуплікація update_id, кінцевий стан підтвердження ⇔ finished_at, ключ черги.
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

/** Копія міграцій ДО міграції з префіксом `before`. */
function folderBefore(before: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ot-mig8-"));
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
  const name = `ot_mig8_${process.pid}_${Date.now()}`;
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

/** Код помилки PostgreSQL (23514 — CHECK, 23505 — унікальність, 23503 — FK) або null. */
async function sqlState(x: Exec, q: string): Promise<string | null> {
  try {
    await x.run(q);
    return null;
  } catch (e) {
    return String((e as { code?: unknown }).code ?? "unknown");
  }
}

const TABLES = [
  "messenger_links",
  "messenger_link_codes",
  "messenger_confirmations",
  "messenger_journal",
  "messenger_outbox",
  "messenger_cursors",
  "messenger_channel_state",
  "messenger_sim_messages",
];
const L1 = "00000000-0000-4000-8000-0000000008a1";
const L2 = "00000000-0000-4000-8000-0000000008a2";
const SHA = "b".repeat(64);
const SHA2 = "0123456789abcdef".repeat(4);

const link = (id: string, f: Record<string, string> = {}) => {
  const base: Record<string, string> = {
    id: `'${id}'`,
    channel: "'telegram'",
    actor_id: "'shopify:1001'",
    actor_role: "'owner'",
    address: "'123456789'",
    ...f,
  };
  return `insert into messenger_links (${Object.keys(base).join(", ")}) values (${Object.values(base).join(", ")})`;
};

async function scenario(x: Exec): Promise<void> {
  await x.migrate(folderBefore("0015_"));
  const before = (await x.run(`select count(*)::int as c from information_schema.tables where table_name like 'messenger_%'`))[0];
  expect(before).toEqual({ c: 0 });
  await x.migrate(MIGRATIONS_FOLDER);
  await x.migrate(MIGRATIONS_FOLDER); // повторний запуск — нічого
  for (const t of TABLES) expect((await x.run(`select count(*)::int as c from ${t}`))[0], t).toEqual({ c: 0 });

  // Прив'язки: формат актора й адреси, одна активна на чат і на користувача.
  expect(await sqlState(x, link(L1))).toBeNull();
  expect(await sqlState(x, link(L2, { actor_id: "'telegram:5'" }))).toBe("23514");
  expect(await sqlState(x, link(L2, { address: "'@user'" }))).toBe("23514");
  expect(await sqlState(x, link(L2, { actor_id: "'shopify:2002'" }))).toBe("23505"); // той самий чат
  expect(await sqlState(x, link(L2, { address: "'987654321'" }))).toBe("23505"); // той самий користувач
  expect(await sqlState(x, link(L2, { actor_id: "'demo-staff'", actor_role: "'staff'", address: "'sim-staff-1'" }))).toBeNull();
  expect(await sqlState(x, `update messenger_links set status = 'disabled' where id = '${L2}'`)).toBe("23514"); // без disabled_at
  expect(await sqlState(x, `update messenger_links set status = 'disabled', disabled_at = now() where id = '${L2}'`)).toBeNull();
  expect(await sqlState(x, `update messenger_links set daily_report_time = '24:00' where id = '${L1}'`)).toBe("23514");
  expect(await sqlState(x, `update messenger_links set state = '{"ns":"o"}' where id = '${L1}'`)).toBe("23514"); // без строку

  // Коди: SHA-256, один чинний на користувача, використаний ⇒ є прив'язка.
  const code = (sha: string) =>
    `insert into messenger_link_codes (channel, actor_id, actor_role, code_sha256, expires_at) values ('telegram', 'shopify:3003', 'staff', '${sha}', now() + interval '10 minutes')`;
  expect(await sqlState(x, code(SHA))).toBeNull();
  expect(await sqlState(x, code(SHA2))).toBe("23505"); // другий чинний код того самого користувача
  expect(await sqlState(x, code("xyz"))).toBe("23514");
  expect(await sqlState(x, `update messenger_link_codes set used_at = now() where code_sha256 = '${SHA}'`)).toBe("23514"); // без link_id

  // Підтвердження: назва дії, кінцевий стан ⇔ finished_at.
  const conf = `insert into messenger_confirmations (id, link_id, actor_id, action, payload_sha256, expires_at) values ('00000000-0000-4000-8000-0000000008c1', '${L1}', 'shopify:1001', 'waybill.create', '${SHA}', now() + interval '10 minutes')`;
  expect(await sqlState(x, conf)).toBeNull();
  expect(await sqlState(x, `update messenger_confirmations set status = 'done'`)).toBe("23514");
  expect(await sqlState(x, `update messenger_confirmations set status = 'done', finished_at = now(), result_code = 'created'`)).toBeNull();
  expect(
    await sqlState(x, `insert into messenger_confirmations (link_id, actor_id, action, payload_sha256, expires_at) values ('${L1}', 'shopify:1001', 'Bad Action', '${SHA}', now() + interval '1 minute')`),
  ).toBe("23514");

  // Журнал: дедуплікація update_id, актор і роль разом.
  const j = `insert into messenger_journal (channel, kind, outcome, update_id) values ('telegram', 'text', 'ok', 77)`;
  expect(await sqlState(x, j)).toBeNull();
  expect(await sqlState(x, j)).toBe("23505");
  expect(await sqlState(x, `insert into messenger_journal (channel, kind, outcome, actor_id) values ('telegram', 'text', 'ok', 'shopify:1')`)).toBe("23514");
  expect(await sqlState(x, `insert into messenger_journal (channel, kind, outcome, address_sha256) values ('telegram', 'start', 'not_linked', 'nope')`)).toBe("23514");

  // Черга: один ключ на прив'язку, sent ⇔ sent_at.
  const ob = `insert into messenger_outbox (channel, link_id, kind, dedupe_key) values ('telegram', '${L1}', 'new_order', 'new_order:1')`;
  expect(await sqlState(x, ob)).toBeNull();
  expect(await sqlState(x, ob)).toBe("23505");
  expect(await sqlState(x, `update messenger_outbox set status = 'sent'`)).toBe("23514");
  expect(await sqlState(x, `insert into messenger_outbox (channel, link_id, kind, dedupe_key) values ('telegram', '${L1}', 'unknown_kind', 'k')`)).toBe("23514");

  // Симулятор — лише адреси sim-…; курсори — перелік джерел.
  expect(await sqlState(x, `insert into messenger_sim_messages (address, direction, message_id, payload) values ('123', 'out', 1, '{}')`)).toBe("23514");
  expect(await sqlState(x, `insert into messenger_cursors (source, cursor_at) values ('orders', now())`)).toBeNull();
  expect(await sqlState(x, `insert into messenger_cursors (source, cursor_at) values ('nope', now())`)).toBe("23514");
}

describe("migration 0015 (stage 8): files", () => {
  it("0015_stage8_messenger follows 0014 and only creates the messenger tables", () => {
    const entries = journalEntries();
    const i15 = entries.findIndex((e) => e.tag === "0015_stage8_messenger");
    const e15 = entries[i15]!;
    const e14 = entries[i15 - 1]!;
    expect(e15).toMatchObject({ idx: 15, tag: "0015_stage8_messenger" });
    expect(e14.tag).toBe("0014_stage7_sidekick");
    expect(e15.when).toBeGreaterThan(e14.when);
    const statements = fs
      .readFileSync(path.join(MIGRATIONS_FOLDER, `${e15.tag}.sql`), "utf8")
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    const STAGE8 = /^(CREATE TABLE "messenger_[a-z_]+"|CREATE (UNIQUE )?INDEX "messenger_[a-z_]+" ON "messenger_[a-z_]+"|ALTER TABLE "messenger_[a-z_]+" ADD CONSTRAINT "messenger_[a-z_]+_fk" FOREIGN KEY)/;
    expect(statements.filter((s) => !STAGE8.test(s))).toEqual([]);
    expect(statements.filter((s) => s.startsWith("CREATE TABLE"))).toHaveLength(TABLES.length);
  });
});

describe("migration 0015 (stage 8): PGlite", () => {
  it("applies after stage 7, is idempotent and enforces the messenger contract", async () => {
    const x = await pgliteExec();
    try {
      await scenario(x);
    } finally {
      await x.close();
    }
  }, 120_000);
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("migration 0015 (stage 8): PostgreSQL", () => {
  it("applies after stage 7, is idempotent and enforces the messenger contract", async () => {
    const x = await pgExec(process.env.TEST_DATABASE_URL!);
    try {
      await scenario(x);
    } finally {
      await x.close();
    }
  }, 120_000);
});
