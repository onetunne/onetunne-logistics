/**
 * Резервна копія (пакет B): повний цикл «копія → відновлення в нову базу → кожна таблиця та сама».
 * Джерело — повне демо (етапи 1–5 + фінансові демо-дані етапу 6, OT_DEMO_FINANCE_SEED) + прив'язки й черга Telegram +
 * значення, що ламаються при проходженні через числа JavaScript (numeric(18,6)/(20,10) з 18 значущими цифрами, bigint
 * > 2^53, мікросекунди timestamptz, JSON null проти SQL NULL у jsonb, text[] з NULL і спецсимволами, керівні символи в
 * тексті), запис із посиланням на себе, де дочірній рядок іде в порядку ключа раніше за батьківський. Ціль — нова
 * база після міграцій і старту застосунку (типові налаштування, правила країн, склад, черга завдань) + сесія Shopify
 * і оренда обробника, які мають пережити відновлення. Порівняння — незалежне від коду копії: md5 тексту запису
 * (`t::text`) кожної таблиці в порядку ключа. PGlite; з TEST_DATABASE_URL — PostgreSQL.
 */
import zlib from "node:zlib";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { seedReferenceData } from "~/db/seed/seed.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { writeAudit } from "~/modules/audit/audit.server";
import { rowsOf } from "~/modules/backup/catalog.server";
import { BACKUP_EXCLUDED_TABLES } from "~/modules/backup/format";
import { verifyBackupFile } from "~/modules/backup/reader.server";
import { findRestoreBlockers, restoreBackupFromFile, type RestoreOutcome } from "~/modules/backup/restore.server";
import { openTestDatabase, OWNER, type TestEnv } from "../helpers";
import { createFinanceDemoEnv, disableFinanceDemoSeed } from "../stage6/demo/helpers";
import { backupLines, backupToBuffer, chunksOf, countRows, sequenceStates, snapshotTables, writeTemp } from "./helpers";

const SECRET_TOKEN = "shpat_backup_roundtrip_secret_0001";
const BIG_ID = "9007199254740993"; // 2^53 + 1 — у числах JavaScript стає 9007199254740992
const RATE = "123456789012.345678"; // 18 значущих цифр
const RATE_PER_UNIT = "12345678.9012345678";
const NOTE = 'Рядок 1\nРядок 2 "лапки" \\ слеш 🙂 \u0001 таб\t';
const SELF_CHILD = "00000000-0000-4000-8000-000000000001";

let env: TestEnv;
let target: DatabaseHandle;
let buffer: Buffer;
let outcome: RestoreOutcome;
let sourceSnapshot: Map<string, { rows: number; md5: string }>;
let sourceSequences: Record<string, string>;
const now = () => new Date();

async function injectEdgeValues(env: TestEnv) {
  const db = env.handle.db;
  // Сесія Shopify (секрет) — не потрапляє в копію.
  await db.execute(sql`insert into shopify_sessions (id, shop, state, "isOnline", "accessToken") values ('offline_src.myshopify.com', 'src.myshopify.com', 'x', false, ${SECRET_TOKEN})`);
  // Telegram: прив'язка, черга, журнал, курсор.
  const [link] = rowsOf(
    await db.execute(sql`insert into messenger_links (channel, actor_id, actor_role, address, notification_prefs)
      values ('telegram', 'demo-owner', 'owner', '700009001', '{"new_order": true, "low_stock": false}'::jsonb) returning id::text as id`),
  );
  await db.execute(sql`insert into messenger_outbox (channel, link_id, kind, dedupe_key, payload) values ('telegram', ${String(link!.id)}::uuid, 'new_order', 'backup-test:1', '{"orderNumber": "#1001"}'::jsonb)`);
  await db.execute(sql`insert into messenger_journal (channel, kind, outcome, action) values ('telegram', 'text', 'ok', 'backup.test')`);
  // Точність: numeric з 18 значущими цифрами, bigint > 2^53, мікросекунди, JSON null / SQL NULL, text[] з NULL.
  await db.execute(sql`insert into fx_rates (source, currency, quote_currency, effective_date, rate, units, rate_per_unit, entered_by, reason)
    values ('manual', 'CHF', 'UAH', '2001-02-03', ${RATE}::numeric, 10000, ${RATE_PER_UNIT}::numeric, 'backup-test', 'precision')`);
  await db.execute(sql`insert into audit_log (id, actor_type, actor_id, action, entity_type, details, created_at)
    values (${BIG_ID}::bigint, 'system', 'system', 'backup.test_precision', 'test',
      '{"a": 1.50, "big": 12345678901234567890.123, "nested": [1, {"n": null}], "s": "лапки \\" і \\\\"}'::jsonb, '2026-01-02 03:04:05.123456+00')`);
  await db.execute(sql`select setval('audit_log_id_seq', ${BIG_ID}::bigint)`);
  const [of] = rowsOf(await db.execute(sql`select order_id::text as id from order_finance order by order_id limit 1`));
  expect(of, "the finance demo has order_finance rows").toBeDefined();
  await db.execute(sql`update order_finance set overrides = 'null'::jsonb, review_reasons = array['a,b', 'c"d', 'e\\f', null, '']::text[] where order_id = ${String(of!.id)}::uuid`);
  // Проблеми: JSON null і SQL NULL в одному стовпці jsonb (демо може не мати відкритих проблем — додаємо свої).
  const [ord] = rowsOf(await db.execute(sql`select id::text as id from orders order by order_number limit 1`));
  await db.execute(sql`insert into issues (order_id, code, severity, field, params, suggestion, fingerprint)
    values (${String(ord!.id)}::uuid, 'BACKUP_TEST_JSON_NULL', 'warning', 'phone', '{}'::jsonb, 'null'::jsonb, 'backup-test:json-null'),
           (${String(ord!.id)}::uuid, 'BACKUP_TEST_SQL_NULL', 'warning', 'phone', '{"n": 1}'::jsonb, null, 'backup-test:sql-null')`);
  await db.execute(sql`update orders set note = ${NOTE} where id = (select id from orders order by order_number limit 1)`);
  // Посилання на себе: дочірній запис (найменший uuid) сторнує батьківський (більший uuid) — вставка одним запитом.
  await db.execute(sql`insert into finance_entries (id, store_id, idempotency_key, category, recognized_on, original_on, fx_on, is_late, is_late_completion,
      amount, currency, order_id, source_type, source_id, reverses_entry_id, details, posted_at, posted_by)
    select ${SELF_CHILD}::uuid, store_id, idempotency_key || ':backup-test', category, recognized_on, original_on, fx_on, is_late, is_late_completion,
      -amount, currency, order_id, source_type, source_id, id, details, posted_at, posted_by
    from finance_entries f
    where reverses_entry_id is null and not exists (select 1 from finance_entries r where r.reverses_entry_id = f.id)
    order by id desc limit 1`);
}

beforeAll(async () => {
  env = await createFinanceDemoEnv();
  disableFinanceDemoSeed();
  await injectEdgeValues(env);
  sourceSnapshot = await snapshotTables(env.handle.db);
  sourceSequences = await sequenceStates(env.handle.db);
  const res = await backupToBuffer({ db: env.handle.db, actor: OWNER, now });
  expect(res.result.ok).toBe(true);
  buffer = res.buffer;

  // Нова база: міграції + старт застосунку (типові рядки) + те, що має пережити відновлення.
  target = await openTestDatabase();
  await seedReferenceData(target.db);
  await enqueueJob(target.db, "monitoring.detect", {}, { dedupeKey: "monitoring.detect" });
  await target.db.execute(sql`insert into shopify_sessions (id, shop, state, "isOnline", "accessToken") values ('offline_target.myshopify.com', 'target.myshopify.com', 'y', false, 'shpat_target_session')`);
  await target.db.execute(sql`insert into app_leases (name, holder, expires_at) values ('job-worker', 'pid-1', now() + interval '1 minute')`);
  await writeAudit(target.db, { ...OWNER, kind: "system", id: "system" }, "shopify.dimensions_synced", { type: "catalog" }, {});
  outcome = await restoreBackupFromFile({ db: target.db, actor: OWNER, now, mode: "demo" }, writeTemp(buffer), { confirm: "ВІДНОВИТИ" });
}, 900_000);

afterAll(async () => {
  disableFinanceDemoSeed();
  await target?.close();
  await env?.close();
});

describe("backup → restore into a new database", () => {
  it("the source is rich: orders, waybills, warehouse, finance, Telegram", () => {
    for (const t of ["orders", "order_line_items", "shipments", "inventory_movements", "production_batches", "finance_entries", "fx_rates", "messenger_links", "messenger_outbox", "audit_log"]) {
      expect(sourceSnapshot.get(t)?.rows ?? 0, t).toBeGreaterThan(0);
    }
  });

  it("the file passes verification and is compatible", async () => {
    const report = await verifyBackupFile(target.db, chunksOf(buffer));
    expect(report.ok).toBe(true);
    expect(report.compatibility?.migration).toBe("same");
    expect(report.compatibility?.schema).toBe(true);
    expect(report.file?.rows).toBe([...sourceSnapshot.values()].reduce((s, t) => s + t.rows, 0));
  });

  it("restore succeeds", () => {
    expect(outcome).toMatchObject({ ok: true });
  });

  it("every table is identical (rows and ordered row checksums); audit_log = source + one backup.restored row; the pending Telegram message is not resent", async () => {
    const restored = await snapshotTables(target.db);
    expect([...restored.keys()].sort()).toEqual([...sourceSnapshot.keys()].sort());
    const differing = [...sourceSnapshot.keys()].filter((t) => t !== "audit_log" && JSON.stringify(sourceSnapshot.get(t)) !== JSON.stringify(restored.get(t)));
    // Контрольні суми всіх таблиць перевірено в транзакції ДО кроку «робота на момент копії вдруге не виконується»
    // (after-restore.server.ts): єдиний рядок черги джерела (pending) після відновлення — skipped, кількість та сама.
    expect(differing).toEqual(["messenger_outbox"]);
    expect(restored.get("messenger_outbox")!.rows).toBe(sourceSnapshot.get("messenger_outbox")!.rows);
    const outboxRows = rowsOf(await target.db.execute(sql`select status, error_code as e from messenger_outbox where dedupe_key = 'backup-test:1'`));
    expect(outboxRows).toEqual([{ status: "skipped", e: "backup.restored" }]);
    expect(restored.get("audit_log")!.rows).toBe(sourceSnapshot.get("audit_log")!.rows + 1);
    const [same] = rowsOf(
      await target.db.execute(sql`select count(*)::int as n from audit_log where action = 'backup.restored' and actor_type = 'user' and actor_id = ${OWNER.id}`),
    );
    expect(Number(same!.n)).toBe(1);
  });

  it("the Shopify session table is not in the file and the target's session (and worker lease) survive", async () => {
    const text = zlib.gunzipSync(buffer).toString("utf8");
    expect(text).not.toContain(SECRET_TOKEN);
    for (const t of BACKUP_EXCLUDED_TABLES) expect(backupLines(buffer)).not.toContain(JSON.stringify(["table", t]));
    const sessions = rowsOf(await target.db.execute(sql`select id from shopify_sessions order by id`)).map((r) => r.id);
    expect(sessions).toEqual(["offline_target.myshopify.com"]);
    expect(await countRows(target.db, "app_leases")).toBe(1);
  });

  it("precision: numeric, bigint > 2^53, microseconds, JSON null vs SQL NULL, arrays, control characters", async () => {
    const db = target.db;
    const [rate] = rowsOf(await db.execute(sql`select rate::text as r, rate_per_unit::text as p from fx_rates where currency = 'CHF' and effective_date = '2001-02-03'`));
    expect(rate).toEqual({ r: RATE, p: RATE_PER_UNIT });
    const [audit] = rowsOf(
      await db.execute(sql`select id::text as id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') as at, details::text as d from audit_log where action = 'backup.test_precision'`),
    );
    expect(audit).toEqual({
      id: BIG_ID,
      at: "2026-01-02 03:04:05.123456",
      d: '{"a": 1.50, "s": "лапки \\" і \\\\", "big": 12345678901234567890.123, "nested": [1, {"n": null}]}',
    });
    const [of] = rowsOf(await db.execute(sql`select overrides::text as o, (overrides is null) as sqlnull, array_to_json(review_reasons)::text as rr from order_finance where jsonb_typeof(overrides) = 'null'`));
    expect(of).toEqual({ o: "null", sqlnull: false, rr: '["a,b","c\\"d","e\\\\f",null,""]' });
    const [iss] = rowsOf(
      await db.execute(sql`select count(*) filter (where jsonb_typeof(suggestion) = 'null')::int as jn, count(*) filter (where suggestion is null)::int as sn from issues`),
    );
    const [srcIss] = rowsOf(
      await env.handle.db.execute(sql`select count(*) filter (where jsonb_typeof(suggestion) = 'null')::int as jn, count(*) filter (where suggestion is null)::int as sn from issues`),
    );
    expect(iss).toEqual(srcIss);
    expect(Number(iss!.jn)).toBeGreaterThanOrEqual(1);
    const [note] = rowsOf(await db.execute(sql`select note from orders where note = ${NOTE}`));
    expect(note?.note).toBe(NOTE);
    const [child] = rowsOf(await db.execute(sql`select reverses_entry_id::text as p from finance_entries where id = ${SELF_CHILD}::uuid`));
    expect(child?.p).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("sequences and identities continue after restore: the same next values, new rows insert", async () => {
    const restored = await sequenceStates(target.db);
    expect(restored).toEqual({ ...sourceSequences, audit_log_id_seq: restored.audit_log_id_seq });
    // audit_log отримав рядок backup.restored після відновлення: наступний id = BIG_ID + 2.
    expect(restored.audit_log_id_seq).toBe((BigInt(BIG_ID) + 2n).toString());
    await writeAudit(target.db, OWNER, "test.after_restore", { type: "test" }, {});
    const [a] = rowsOf(await target.db.execute(sql`select id::text as id from audit_log where action = 'test.after_restore'`));
    expect(a?.id).toBe((BigInt(BIG_ID) + 2n).toString());
    // Ідентичність GENERATED ALWAYS (finance_entries.seq): нова вставка без seq отримує наступне значення.
    const [maxSeq] = rowsOf(await target.db.execute(sql`select max(seq)::text as m from finance_entries`));
    const [ins] = rowsOf(
      await target.db.execute(sql`insert into finance_entries (store_id, idempotency_key, category, recognized_on, original_on, fx_on, amount, currency, source_type, source_id, posted_by)
        select store_id, 'backup-test:after-restore', category, recognized_on, original_on, fx_on, amount, currency, source_type, source_id, 'system'
        from finance_entries limit 1 returning seq::text as seq`),
    );
    expect(BigInt(String(ins!.seq))).toBeGreaterThan(BigInt(String(maxSeq!.m)));
    expect(ins!.seq).toBe(sourceSequences.finance_entries_seq_seq);
  });

  it("after restore the database is no longer empty: a second restore is refused", async () => {
    const blockers = await findRestoreBlockers(target.db);
    expect(blockers.empty).toBe(false);
    const again = await restoreBackupFromFile({ db: target.db, actor: OWNER, now, mode: "demo" }, writeTemp(buffer), { confirm: "ВІДНОВИТИ" });
    expect(again).toMatchObject({ ok: false, refusal: "not_empty" });
  });
});
