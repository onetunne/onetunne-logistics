/**
 * Резервна копія: робота «на момент копії» після відновлення НЕ виконується вдруге (after-restore.server.ts).
 * Джерело — копія з чергою повідомлень, підтвердженнями бота, активною масовою операцією, завданнями з наслідками поза
 * застосунком і безпечними завданнями, курсором сповіщень. Після відновлення: повідомлення пропущено, підтвердження
 * закрито, операцію скасовано, лише небезпечні завдання скасовано, курсори — «зараз», журнал — кількості.
 * Перевірка контрольних сум відбувається ДО цього кроку (відновлення вдале — таблиці дорівнювали копії).
 * PGlite; з TEST_DATABASE_URL — PostgreSQL.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { seedReferenceData } from "~/db/seed/seed.server";
import { RESTORE_STALE_CODE, RESTORE_STALE_JOB_TYPES } from "~/modules/backup/after-restore.server";
import { rowsOf } from "~/modules/backup/catalog.server";
import { restoreBackupFromFile, type RestoreOutcome } from "~/modules/backup/restore.server";
import { MESSENGER_JOB } from "~/modules/messenger/jobs";
import { JOB } from "~/modules/shopify-sync/jobs";
import { openTestDatabase, OWNER } from "../helpers";
import { backupToBuffer, writeTemp } from "./helpers";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const RESTORE_AT = new Date("2026-12-15T12:00:00.000Z");

let source: DatabaseHandle;
let target: DatabaseHandle;
let outcome: RestoreOutcome;

async function addStaleWork(db: DatabaseHandle["db"]) {
  const [link] = rowsOf(
    await db.execute(sql`insert into messenger_links (channel, actor_id, actor_role, address) values ('telegram', 'demo-owner', 'owner', '700009002') returning id::text as id`),
  );
  const linkId = String(link!.id);
  // Черга: очікує (у т. ч. розпочате надсилання) і вже надіслане.
  await db.execute(sql`insert into messenger_outbox (channel, link_id, kind, dedupe_key, payload) values ('telegram', ${linkId}::uuid, 'new_order', 'stale:1', '{}'::jsonb)`);
  await db.execute(sql`insert into messenger_outbox (channel, link_id, kind, dedupe_key, payload, inflight_at) values ('telegram', ${linkId}::uuid, 'problem_alert', 'stale:2', '{}'::jsonb, now())`);
  await db.execute(sql`insert into messenger_outbox (channel, link_id, kind, dedupe_key, payload, status, sent_at) values ('telegram', ${linkId}::uuid, 'new_order', 'sent:1', '{}'::jsonb, 'sent', now())`);
  // Курсор джерела сповіщень у минулому.
  await db.execute(sql`insert into messenger_cursors (source, cursor_at) values ('orders', '2026-12-01T00:00:00Z'), ('picking', '2026-12-01T00:00:00Z')`);
  // Підтвердження бота: очікує, виконується, уже виконане.
  for (const [status, finished] of [["pending", false], ["executing", false], ["done", true]] as const) {
    await db.execute(sql`insert into messenger_confirmations (link_id, actor_id, action, payload, payload_sha256, status, expires_at, finished_at)
      values (${linkId}::uuid, 'demo-owner', 'waybill.create', '{}'::jsonb, ${sha(status)}, ${status}, now() + interval '10 minutes', ${finished ? sql`now()` : null})`);
  }
  // Масова операція: підтверджена (у черзі) і вже завершена.
  await db.execute(sql`insert into bulk_operations (kind, status, actor_id, actor_role, ids_sha256, item_count, confirmed_at, expires_at)
    values ('waybills.create', 'queued', 'demo-owner', 'owner', ${sha("bulk-1")}, 3, now(), now() + interval '15 minutes')`);
  await db.execute(sql`insert into bulk_operations (kind, status, actor_id, actor_role, ids_sha256, item_count, confirmed_at, started_at, finished_at, expires_at)
    values ('orders.resync', 'completed', 'demo-owner', 'owner', ${sha("bulk-2")}, 2, now(), now(), now(), now() + interval '15 minutes')`);
  // Завдання: з наслідками поза застосунком (у черзі й «виконується») і безпечні (лише читання / ідемпотентні).
  const job = (type: string, status: "queued" | "running", key: string) =>
    db.execute(sql`insert into jobs (type, status, dedupe_key, locked_by, locked_at) values (${type}, ${status}, ${key},
      ${status === "running" ? "wl-old" : null}, ${status === "running" ? sql`now()` : null})`);
  await job(MESSENGER_JOB.action, "queued", "a1");
  await job(MESSENGER_JOB.action, "running", "a2");
  await job(JOB.bulkOperation, "queued", "b1");
  await job(JOB.pushOrder, "queued", "p1");
  await job(JOB.syncOrder, "queued", "s1");
  await job(JOB.trackingPoll, "queued", "t1");
  await job(JOB.fulfillShipment, "queued", "f1");
}

beforeAll(async () => {
  source = await openTestDatabase();
  await seedReferenceData(source.db);
  await addStaleWork(source.db);
  const res = await backupToBuffer({ db: source.db, actor: OWNER, now: () => new Date() });
  expect(res.result.ok).toBe(true);
  target = await openTestDatabase();
  await seedReferenceData(target.db);
  outcome = await restoreBackupFromFile({ db: target.db, actor: OWNER, now: () => RESTORE_AT, mode: "demo" }, writeTemp(res.buffer), { confirm: "ВІДНОВИТИ" });
}, 300_000);

afterAll(async () => {
  await target?.close();
  await source?.close();
});

describe("restore: work pending at the backup moment is not run a second time", () => {
  it("the restore succeeds and reports what was settled", () => {
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.settled).toEqual({ outbox: 2, cursors: 2, confirmations: 2, bulkOperations: 1, jobs: 4 });
  });

  it("pending Telegram messages are skipped (also the one in flight); a sent one stays sent", async () => {
    const rows = rowsOf(await target.db.execute(sql`select dedupe_key as k, status, error_code as e, inflight_at is null as cleared from messenger_outbox order by dedupe_key`));
    expect(rows).toEqual([
      { k: "sent:1", status: "sent", e: null, cleared: true },
      { k: "stale:1", status: "skipped", e: RESTORE_STALE_CODE, cleared: true },
      { k: "stale:2", status: "skipped", e: RESTORE_STALE_CODE, cleared: true },
    ]);
  });

  it("notification cursors move to the restore moment (no burst about events between backup and restore)", async () => {
    const rows = rowsOf(await target.db.execute(sql`select source, cursor_at from messenger_cursors order by source`));
    expect(rows.map((r) => [r.source, new Date(String(r.cursor_at)).toISOString()])).toEqual([
      ["orders", RESTORE_AT.toISOString()],
      ["picking", RESTORE_AT.toISOString()],
    ]);
  });

  it("bot confirmations: pending → expired, executing → failed; a finished one is unchanged", async () => {
    const rows = rowsOf(await target.db.execute(sql`select status, result_code as r, finished_at is not null as fin from messenger_confirmations order by status`));
    expect(rows).toEqual([
      { status: "done", r: null, fin: true },
      { status: "expired", r: RESTORE_STALE_CODE, fin: true },
      { status: "failed", r: RESTORE_STALE_CODE, fin: true },
    ]);
  });

  it("an active bulk operation is cancelled; a completed one is unchanged", async () => {
    const rows = rowsOf(await target.db.execute(sql`select kind, status, finished_at is not null as fin, version from bulk_operations order by kind desc`));
    expect(rows).toEqual([
      { kind: "waybills.create", status: "cancelled", fin: true, version: 2 },
      { kind: "orders.resync", status: "completed", fin: true, version: 1 },
    ]);
  });

  it("only jobs with effects outside the app (confirmed by a person / carrying backup-time data) are cancelled; read-only and idempotent jobs run", async () => {
    const rows = rowsOf(await target.db.execute(sql`select type, status, last_error as e, locked_by as l from jobs where dedupe_key in ('a1','a2','b1','p1','s1','t1','f1') order by dedupe_key`));
    expect(rows).toEqual([
      { type: MESSENGER_JOB.action, status: "failed", e: RESTORE_STALE_CODE, l: null },
      { type: MESSENGER_JOB.action, status: "failed", e: RESTORE_STALE_CODE, l: null },
      { type: JOB.bulkOperation, status: "failed", e: RESTORE_STALE_CODE, l: null },
      { type: JOB.fulfillShipment, status: "queued", e: null, l: null },
      { type: JOB.pushOrder, status: "failed", e: RESTORE_STALE_CODE, l: null },
      { type: JOB.syncOrder, status: "queued", e: null, l: null },
      { type: JOB.trackingPoll, status: "queued", e: null, l: null },
    ]);
    expect([...RESTORE_STALE_JOB_TYPES].sort()).toEqual([JOB.bulkOperation, MESSENGER_JOB.action, JOB.pushOrder].sort());
  });

  it("the restore journal row carries the counts (no personal data)", async () => {
    const [row] = rowsOf(await target.db.execute(sql`select details from audit_log where action = 'backup.restored'`));
    expect(row!.details).toMatchObject({ staleOutbox: 2, staleConfirmations: 2, staleBulkOperations: 1, staleJobs: 4 });
  });
});
