/**
 * Міграція 0017 (стабілізація перед запуском: повернення посилок, надійність Telegram, один обробник завдань):
 * - іде після 0016 і лише додає (таблиця app_leases, колонки shipments / messenger_outbox / messenger_links /
 *   messenger_journal); наявні дані не змінюються, крім позначки завершення в журналі бота;
 * - рядки messenger_journal до міграції отримують finished_at = at (вважаються обробленими — повторна доставка того
 *   самого update_id так і лишається повтором); нові колонки решти таблиць — null;
 * - повторний запуск нічого не робить.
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ot-mig17-"));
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
  const name = `ot_mig17_${process.pid}_${Date.now()}`;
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

const ORDER = "00000000-0000-4000-8000-0000000017a1";
const SHIPMENT = "00000000-0000-4000-8000-0000000017b1";
const LINK = "00000000-0000-4000-8000-0000000017c1";
const OUTBOX = "00000000-0000-4000-8000-0000000017d1";

async function scenario(x: Exec): Promise<void> {
  await x.migrate(folderBefore("0017_"));
  // Дані до міграції: замовлення з накладною, прив'язка Telegram, рядок черги й два рядки журналу бота.
  await x.run(
    `insert into orders (id, source, order_number, status, currency, subtotal, total) values ('${ORDER}', 'demo', '#1701', 'in_transit', 'EUR', '10.00', '10.00')`,
  );
  await x.run(
    `insert into shipments (id, order_id, carrier_code, mode, status, carrier_reference, waybill_number, tracking_status, created_by)
     values ('${SHIPMENT}', '${ORDER}', 'nova_post', 'live', 'created', 'OT-1701-1', '20450000001701', 'in_transit', 'shopify:1')`,
  );
  await x.run(
    `insert into messenger_links (id, channel, actor_id, actor_role, address) values ('${LINK}', 'telegram', 'shopify:1', 'owner', '1001')`,
  );
  await x.run(
    `insert into messenger_outbox (id, channel, link_id, kind, dedupe_key, payload) values ('${OUTBOX}', 'telegram', '${LINK}', 'system_error', 'k1', '{}'::jsonb)`,
  );
  await x.run(
    `insert into messenger_journal (at, channel, update_id, kind, action, outcome) values
       ('2026-12-01T10:00:00Z', 'telegram', 77, 'callback', 'none', 'error'),
       ('2026-12-01T10:05:00Z', 'telegram', null, 'notification', 'notify.system_error', 'ok')`,
  );

  await x.migrate(MIGRATIONS_FOLDER);
  await x.migrate(MIGRATIONS_FOLDER); // повторний запуск — нічого

  // Журнал: наявні рядки — завершені (finished_at = at).
  const journal = await x.run(`select update_id::int as update_id, (finished_at = at) as same from messenger_journal order by at`);
  expect(journal).toEqual([
    { update_id: 77, same: true },
    { update_id: null, same: true },
  ]);

  // Нові колонки інших таблиць — null; дані не змінились.
  const sh = (
    await x.run(
      `select waybill_number, tracking_status, return_detected_at, return_reason, return_waybill_number, return_tracking_status,
              return_carrier_status_code, return_status_at, return_last_tracked_at, returned_at, delivery_unconfirmed_at
       from shipments where id = '${SHIPMENT}'`,
    )
  )[0];
  expect(sh).toEqual({
    waybill_number: "20450000001701",
    tracking_status: "in_transit",
    return_detected_at: null,
    return_reason: null,
    return_waybill_number: null,
    return_tracking_status: null,
    return_carrier_status_code: null,
    return_status_at: null,
    return_last_tracked_at: null,
    returned_at: null,
    delivery_unconfirmed_at: null,
  });
  expect((await x.run(`select status, inflight_at from messenger_outbox where id = '${OUTBOX}'`))[0]).toEqual({ status: "pending", inflight_at: null });
  expect((await x.run(`select status, blocked_at, blocked_code from messenger_links where id = '${LINK}'`))[0]).toEqual({
    status: "active",
    blocked_at: null,
    blocked_code: null,
  });

  // Оренда: один рядок на назву.
  await x.run(`insert into app_leases (name, holder, expires_at) values ('job-worker', 'w-1', now() + interval '30 seconds')`);
  let dup: string | null = null;
  try {
    await x.run(`insert into app_leases (name, holder, expires_at) values ('job-worker', 'w-2', now())`);
  } catch (e) {
    dup = String((e as { code?: unknown }).code ?? "unknown");
  }
  expect(dup).toBe("23505");
}

describe("migration 0017 (stabilization): files", () => {
  it("0017_stabilization follows 0016 and only adds (no drops, no type changes)", () => {
    const entries = journalEntries();
    const i17 = entries.findIndex((e) => e.tag === "0017_stabilization");
    expect(i17).toBeGreaterThan(0);
    expect(entries[i17]).toMatchObject({ idx: 17 });
    expect(entries[i17 - 1]!.tag).toBe("0016_ops_priorities");
    expect(entries[i17]!.when).toBeGreaterThan(entries[i17 - 1]!.when);
    const sql = fs.readFileSync(path.join(MIGRATIONS_FOLDER, "0017_stabilization.sql"), "utf8");
    const statements = sql
      .split("--> statement-breakpoint")
      .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
      .filter(Boolean);
    for (const s of statements) {
      expect(s, s).toMatch(/^(CREATE TABLE "app_leases"|ALTER TABLE "\w+" ADD COLUMN|UPDATE "messenger_journal" SET "finished_at" = "at")/);
    }
    expect(sql).not.toMatch(/\bDROP\b|ALTER COLUMN|DELETE FROM|TRUNCATE/i);
  });
});

describe("migration 0017 (stabilization): PGlite", () => {
  it("applies on top of 0016 data, keeps rows, backfills the bot journal", async () => {
    const x = await pgliteExec();
    try {
      await scenario(x);
    } finally {
      await x.close();
    }
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("migration 0017 (stabilization): PostgreSQL", () => {
  it("applies on top of 0016 data, keeps rows, backfills the bot journal", async () => {
    const x = await pgExec(process.env.TEST_DATABASE_URL!);
    try {
      await scenario(x);
    } finally {
      await x.close();
    }
  });
});
