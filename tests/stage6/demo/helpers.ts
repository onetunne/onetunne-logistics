/**
 * Етап 6, WP11: спільне для тестів фінансових демо-даних. У Vitest фінансові демо-дані засіваються лише на явний запит
 * (DEMO_FINANCE_SEED_ENV = "1" — demo-finance.server.ts): тести інших пакетів засівають власні курси й факти.
 */
import { PgTable } from "drizzle-orm/pg-core";
import { getTableConfig } from "drizzle-orm/pg-core";
import type { Db } from "~/db/client.server";
import * as schema from "~/db/schema";
import { FINANCE_DEMO_RESET_TABLES } from "~/db/seed/seed.server";
import { DEMO_FINANCE_SEED_ENV } from "~/db/seed/demo-finance.server";
import { createTestEnv, type TestEnv } from "../../helpers";

export function enableFinanceDemoSeed(): void {
  process.env[DEMO_FINANCE_SEED_ENV] = "1";
}

export function disableFinanceDemoSeed(): void {
  delete process.env[DEMO_FINANCE_SEED_ENV];
}

/** Тестова база з повним демо (етапи 1–5 + фінансові демо-дані). */
export async function createFinanceDemoEnv(opts: { seed?: boolean } = {}): Promise<TestEnv> {
  enableFinanceDemoSeed();
  return createTestEnv(opts);
}

export const nameOf = (t: PgTable) => getTableConfig(t).name;

const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TS_G = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;

/**
 * Нормалізація рядка: без власного id, uuid → <uuid>, часові мітки → <ts>, без лічильників (*seq) і проміжних знімків
 * стану (*After); дати (yyyy-mm-dd), суми, коди й кількості — як є (ті самі дати в межах одного дня заповнення).
 */
export function normalizeRow(v: unknown): unknown {
  if (v instanceof Date) return "<ts>";
  if (typeof v === "string") return v.replace(TS_G, "<ts>").replace(UUID_G, "<uuid>");
  if (Array.isArray(v)) return v.map(normalizeRow);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) if (k !== "id" && !/seq$/i.test(k) && !/After$/.test(k)) out[k] = normalizeRow((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

/** Повний відбиток фінансових таблиць (мультимножина нормалізованих рядків кожної таблиці) + магазин і стан. */
export async function financeFingerprint(db: Db): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of [...FINANCE_DEMO_RESET_TABLES, schema.stores, schema.financeState]) {
    const rows = await db.select().from(t as PgTable);
    out[nameOf(t as PgTable)] = rows.map((r) => JSON.stringify(normalizeRow(r))).sort();
  }
  return out;
}
