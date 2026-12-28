/**
 * Резервна копія (пакет B): каталог таблиць і визначення «порожньої бази» на справжній схемі (усі міграції).
 *  - у копії — кожна таблиця схеми public, крім shopify_sessions (токени доступу) і app_leases; схеми ot_archive_* — ні;
 *  - кожна таблиця копії має явне правило відновлення (нова таблиця без правила — тест падає, а не тихо «блокує»);
 *  - порядок — батьківські таблиці перед дочірніми; циклів між таблицями й посилань назовні немає; послідовності —
 *    лише таблиць копії; у кожної таблиці є первинний ключ (стабільний порядок рядків);
 *  - нова база після старту застосунку «порожня»; рядки застосунку не заважають; налаштування / працівники / Telegram /
 *    історія дій і замовлення з Shopify — «буде замінено»; робота людей (замовлення демо, змінене людиною замовлення,
 *    матеріал складу) — блокує.
 * PGlite; з TEST_DATABASE_URL — PostgreSQL.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { seedReferenceData } from "~/db/seed/seed.server";
import { writeAudit } from "~/modules/audit/audit.server";
import { loadBackupCatalog, rowsOf, type BackupCatalog } from "~/modules/backup/catalog.server";
import { BACKUP_EXCLUDED_TABLES } from "~/modules/backup/format";
import { RESTORE_RULES } from "~/modules/backup/restore-rules";
import { findRestoreBlockers } from "~/modules/backup/restore.server";
import { loadBackupPageState, loadBackupStatus } from "~/modules/backup/status.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { openTestDatabase, OWNER } from "../helpers";

let db: DatabaseHandle;
let catalog: BackupCatalog;

beforeAll(async () => {
  db = await openTestDatabase();
  await seedReferenceData(db.db);
  catalog = await loadBackupCatalog(db.db);
}, 120_000);

afterAll(async () => db?.close());

describe("catalog", () => {
  it("every public table except the Shopify sessions and worker leases; never another schema", async () => {
    const all = rowsOf(await db.db.execute(sql`select tablename::text as t from pg_tables where schemaname = 'public' order by 1`)).map((r) => String(r.t));
    expect(all).toEqual(expect.arrayContaining([...BACKUP_EXCLUDED_TABLES]));
    expect(catalog.tables.map((t) => t.name).sort()).toEqual(all.filter((t) => !BACKUP_EXCLUDED_TABLES.includes(t)).sort());
    // Архів переходу магазину (ot_archive_*) — інша схема: у каталог не потрапляє.
    await db.db.execute(sql.raw(`create schema ot_archive_test`));
    await db.db.execute(sql.raw(`create table ot_archive_test.orders (id int primary key)`));
    expect((await loadBackupCatalog(db.db)).tables.map((t) => t.name)).toEqual(catalog.tables.map((t) => t.name));
    await db.db.execute(sql.raw(`drop schema ot_archive_test cascade`));
  });

  it("every backed-up table has an explicit restore rule and every rule names a real table", () => {
    const names = catalog.tables.map((t) => t.name);
    expect(names.filter((t) => !(t in RESTORE_RULES))).toEqual([]);
    expect(Object.keys(RESTORE_RULES).filter((t) => !names.includes(t))).toEqual([]);
  });

  it("parents before children, no cycles, no references to excluded tables, every table has a primary key", () => {
    expect(catalog.cyclic).toEqual([]);
    expect(catalog.externalReferences).toEqual([]);
    const position = new Map(catalog.tables.map((t, i) => [t.name, i]));
    for (const t of catalog.tables) for (const p of t.parents) expect(position.get(p)!, `${p} before ${t.name}`).toBeLessThan(position.get(t.name)!);
    expect(catalog.tables.filter((t) => t.primaryKey.length === 0).map((t) => t.name)).toEqual([]);
    expect(catalog.tables.filter((t) => t.selfReferencing).map((t) => t.name).sort()).toEqual(["carrier_invoices", "finance_entries", "finance_expenses"]);
    expect(catalog.tables.filter((t) => t.identityAlways).map((t) => t.name).sort()).toEqual(["finance_entries", "inventory_movements", "inventory_valuations"]);
  });

  it("sequences: every public sequence belongs to a backed-up table", async () => {
    const all = rowsOf(await db.db.execute(sql`select c.oid::regclass::text as s from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'S' and n.nspname = 'public'`));
    expect(catalog.sequences.map((s) => s.sequence).sort()).toEqual(all.map((r) => String(r.s)).sort());
    expect(catalog.sequences.length).toBeGreaterThanOrEqual(8);
  });
});

describe("empty database", () => {
  const replaced = async () => {
    const b = await findRestoreBlockers(db.db);
    return { empty: b.empty, blocking: b.blocking.map((x) => x.table).sort(), replaceable: [...new Set(b.replaceable.map((x) => x.group))].sort() };
  };

  it("a new database after start (default settings, country rules, warehouse, recurring jobs, system history) is empty", async () => {
    await enqueueJob(db.db, "monitoring.detect", {}, { dedupeKey: "monitoring.detect" });
    await writeAudit(db.db, SYSTEM_ACTOR, "inventory_sync.in_sync", { type: "inventory" }, {});
    await db.db.execute(sql`insert into staff_members (shopify_user_id, display_name) values ('555', 'Shopify user 555')`);
    await db.db.execute(sql`update stores set shop_domain = 'new-db.myshopify.com' where id = 'default'`);
    // Автоматичне заповнення налаштувань (modules/autoconfig) у новій базі — теж не робота людей.
    await db.db.execute(sql`insert into settings (key, value, version, updated_by) values ('state.autoconfig', '{}'::jsonb, 1, ${SYSTEM_ACTOR.id})`);
    await db.db.execute(sql`insert into settings_history (key, version, value, changed_by) values ('tracking', 98, '{}'::jsonb, ${SYSTEM_ACTOR.id})`);
    await db.db.execute(sql`insert into country_rules_history (country_code, version, value, changed_by, source) values ('AT', 2, '{}'::jsonb, ${SYSTEM_ACTOR.id}, 'verify')`);
    expect(await replaced()).toEqual({ empty: true, blocking: [], replaceable: [] });
    const state = await loadBackupPageState(db.db, { now: new Date() });
    expect(state.restore.empty).toBe(true);
    expect(state.migration?.idx).toBeGreaterThan(0);
    expect(state).toMatchObject({ lastDownloadAt: null, daysSince: null, stale: true, remindAfterDays: 7 });
  });

  it("set-up of the new database and orders imported from Shopify are listed as «will be replaced», not blocking", async () => {
    await writeAudit(db.db, OWNER, "shopify.full_sync_requested", { type: "shop", id: "new-db.myshopify.com" }, { since: "2026-10-01" });
    await db.db.execute(sql`insert into settings_history (key, version, value, changed_by) values ('telegram', 99, '{}'::jsonb, ${OWNER.id})`);
    await db.db.execute(sql`insert into messenger_links (channel, actor_id, actor_role, address) values ('telegram', 'shopify:1001', 'owner', '700001')`);
    await db.db.execute(sql`insert into orders (source, shopify_order_id, order_number, currency, subtotal, total) values ('shopify', 'gid://shopify/Order/9001', '#9001', 'UAH', '100.00', '100.00')`);
    expect(await replaced()).toEqual({ empty: true, blocking: [], replaceable: ["history", "orders", "settings", "telegram"] });
  });

  it("work of people blocks: a demo / manual order, a person's change of an order, a warehouse material", async () => {
    await db.db.execute(sql`insert into orders (source, order_number, currency, subtotal, total) values ('demo', '#D1', 'UAH', '1.00', '1.00')`);
    expect(await replaced()).toMatchObject({ empty: false, blocking: ["orders"] });
    await db.db.execute(sql`delete from orders where order_number = '#D1'`);
    await db.db.execute(sql`insert into order_changes (order_id, field, old_value, new_value, source, actor_id)
      select id, 'note', null, 'x', 'manual', ${OWNER.id} from orders where order_number = '#9001'`);
    expect(await replaced()).toMatchObject({ empty: false, blocking: ["order_changes"] });
    await db.db.execute(sql`delete from order_changes`);
    await db.db.execute(sql`insert into packaging_materials (code, name, kind) values ('BOX-T', 'Box', 'box')`);
    expect(await replaced()).toMatchObject({ empty: false, blocking: ["packaging_materials"] });
    await db.db.execute(sql`delete from packaging_materials`);
    expect((await replaced()).empty).toBe(true);
  });

  it("the last download date comes from the history (backup.downloaded), the reminder after 7 days", async () => {
    await db.db.execute(sql`insert into audit_log (actor_type, actor_id, action, entity_type, details, created_at)
      values ('user', ${OWNER.id}, 'backup.downloaded', 'backup', '{}'::jsonb, '2026-12-01 10:00:00+00')`);
    expect(await loadBackupStatus(db.db, { now: new Date("2026-12-07T09:00:00Z") })).toEqual({
      lastDownloadAt: "2026-12-01T10:00:00.000Z",
      daysSince: 5,
      stale: false,
      remindAfterDays: 7,
    });
    expect(await loadBackupStatus(db.db, { now: new Date("2026-12-08T10:00:00Z") })).toMatchObject({ daysSince: 7, stale: true });
    // Рядок журналу копії не робить базу «непорожньою».
    expect((await replaced()).empty).toBe(true);
  });
});
