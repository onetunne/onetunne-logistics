/**
 * Службовий стан застосунку: те, що має пережити перезавантаження сторінки й перезапуск сервера, але НЕ є налаштуванням
 * (останній результат звірки з накладними Nova Post, звіт автоматичного заповнення).
 *
 * Зберігається рядком таблиці settings з ключем «state.<назва>» — без міграції бази: резервні копії, зроблені раніше,
 * лишаються придатними для відновлення, а відкат на попередню версію нічого не ламає. loadSettings бере лише ключі
 * settingsSchemas, тож ці рядки не потрапляють ні в налаштування, ні в їх експорт; settings_history й audit_log не
 * пишуться (це не рішення людини).
 *
 * Значення загорнуте в { format, shop, data }: інший format (стан записала інша версія застосунку) або інший магазин
 * (базу перенесли на інший магазин) → стану немає, його створить наступний запуск.
 */
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { DbOrTx } from "~/db/client.server";
import { settings } from "~/db/schema";
import { logger } from "~/lib/logger.server";

export const APP_STATE_KEYS = [
  /** Останній результат звірки з накладними Nova Post (carrier-review/review-state.server.ts). */
  "state.nova_post_review",
  /** Накладні кабінету Nova Post ↔ замовлення: захист від другої накладної (carrier-review/cabinet-state.server.ts). */
  "state.nova_post_cabinet",
  /** Звіт і пам'ять автоматичного заповнення (autoconfig/engine.server.ts). */
  "state.autoconfig",
  /** Хто може платити мито за країнами — довідник Nova Post (customs/customs-fees.server.ts). */
  "state.nova_post_customs_fees",
  /** Який спосіб відстеження Nova Post працює для накладних магазину (tracking). */
  "state.nova_post_tracking",
  /** Остання перевірка «усі замовлення Shopify є в застосунку» (shopify-sync/completeness.server.ts). */
  "state.orders_check",
  /** Які поля товарів (метаполя) заповнено в Shopify — лише назви полів і кількості (shopify-sync/product-fields.server.ts). */
  "state.shopify_product_fields",
  /** Коробки, які люди обрали для нестандартного складу (packaging/box-memory.server.ts). */
  "state.box_memory",
] as const;
export type AppStateKey = (typeof APP_STATE_KEYS)[number];

/** Більший стан не зберігається (захист бази): звірка читає ≤ 500 накладних, звіт — ≤ кількох десятків рядків. */
export const APP_STATE_MAX_CHARS = 1_000_000;

export interface AppStateEnvelope<T> {
  data: T;
  savedAt: Date;
}

export interface AppStateSlot {
  key: AppStateKey;
  /** Версія форми даних: збільшується, коли змінюється тип data. */
  format: number;
  /** Магазин, якому належать дані; null — стан не залежить від магазину. */
  shop: string | null;
}

const envelopeSchema = z.object({ format: z.number().int(), shop: z.string().nullable(), data: z.unknown() });

/** Останній збережений стан або null (немає, інша версія форми, інший магазин). */
export async function readAppState<T>(db: DbOrTx, slot: AppStateSlot): Promise<AppStateEnvelope<T> | null> {
  const [row] = await db.select({ value: settings.value, updatedAt: settings.updatedAt }).from(settings).where(eq(settings.key, slot.key));
  if (!row) return null;
  const parsed = envelopeSchema.safeParse(row.value);
  if (!parsed.success || parsed.data.format !== slot.format || parsed.data.shop !== slot.shop) return null;
  return { data: parsed.data.data as T, savedAt: row.updatedAt };
}

/** Зберігає стан (останній запис перемагає). Завеликий стан не зберігається — false. */
export async function writeAppState<T>(db: DbOrTx, slot: AppStateSlot, data: T, opts: { now: Date; actorId: string }): Promise<boolean> {
  const value = { format: slot.format, shop: slot.shop, data };
  const size = JSON.stringify(value).length;
  if (size > APP_STATE_MAX_CHARS) {
    logger.warn("app_state.too_large", { key: slot.key, size });
    return false;
  }
  await db
    .insert(settings)
    .values({ key: slot.key, value, version: 1, updatedBy: opts.actorId, updatedAt: opts.now })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value, version: sql`${settings.version} + 1`, updatedBy: opts.actorId, updatedAt: opts.now },
    });
  return true;
}
