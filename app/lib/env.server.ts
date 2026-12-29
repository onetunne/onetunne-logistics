import { z } from "zod";

/**
 * Централізована перевірка змінних середовища.
 * Секрети читаються лише тут і ніколи не логуються.
 */
const bool = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");

/** Рядок без пробілів по краях; порожній → undefined. */
const trimmed = z
  .string()
  .optional()
  .transform((v) => v?.trim() || undefined);

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  DEMO_MODE: bool,
  DEMO_DATA_DIR: z.string().optional(),
  DEMO_PASSWORD: z.string().optional(),
  SESSION_SECRET: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  AUTO_MIGRATE: z.enum(["true", "false"]).optional(),
  // Ключі Shopify, вставлені з телефона, часто мають пробіл / перенесення рядка в кінці: з ним підпис Session Token
  // не сходиться (401). Обрізаємо пробіли; порожнє значення = не задано. APP_URL — без `/` у кінці.
  SHOPIFY_API_KEY: trimmed,
  SHOPIFY_API_SECRET: trimmed,
  SHOPIFY_APP_URL: trimmed.transform((v) => v?.replace(/\/+$/, "") || undefined),
  SCOPES: trimmed,
  SHOP_CUSTOM_DOMAIN: z.string().optional(),
  OWNER_SHOPIFY_USER_IDS: z.string().optional(),
  /** Ключ Nova Post API v1.0 (бізнес-кабінет new.novaposhta.ua → Налаштування → Безпека). */
  NOVA_POSHTA_API_KEY: z.string().optional(),
  /** Базова адреса Nova Post API; для відправника з України — https://api.novaposhta.ua/v.1.0. */
  NOVA_POSHTA_API_BASE: z.string().url().optional(),
  /**
   * Дозвіл власника на створення РЕАЛЬНИХ накладних Nova Post. За замовчуванням вимкнено:
   * без "true" адаптер не надсилає POST /shipments (розрахунок, відстеження, друк і скасування працюють).
   */
  NOVA_POST_SHIPMENTS_ENABLED: bool,
  /**
   * Етап 8: токен Telegram-бота від @BotFather. Лише змінна середовища (Render → Environment); у коді, базі й журналах
   * його немає. Без токена бот вимкнено: вебхук відповідає 404, сповіщення не надсилаються.
   */
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  /**
   * Етап 8 (A1): публічна адреса web-сервісу на Render (https://<сервіс>.onrender.com) — Render задає її сам (R6), вручну
   * не потрібно. Демо бере з неї адресу вебхука Telegram; адресу із запиту за проксі не бере (X-Forwarded-* надсилає клієнт).
   * Робочий режим її не використовує (там SHOPIFY_APP_URL).
   */
  RENDER_EXTERNAL_URL: z.string().optional(),
  /** true — вимкнути перевірку сервера (/ops/check, modules/ops) без нового коміту. */
  OPS_ACCESS_DISABLED: bool,
  /** Коміт розгортання — Render задає сам (лише для позначки екземпляра в /healthz). */
  RENDER_GIT_COMMIT: z.string().optional(),
});

export type AppEnv = z.infer<typeof EnvSchema> & {
  shopifyConfigured: boolean;
  ownerShopifyUserIds: ReadonlySet<string>;
};

let cached: AppEnv | null = null;

export function readEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const parsed = EnvSchema.parse(source);
  const shopifyConfigured = Boolean(
    parsed.SHOPIFY_API_KEY && parsed.SHOPIFY_API_SECRET && parsed.SHOPIFY_APP_URL,
  );
  const env: AppEnv = {
    ...parsed,
    shopifyConfigured,
    ownerShopifyUserIds: new Set(
      (parsed.OWNER_SHOPIFY_USER_IDS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  };
  assertSafeConfiguration(env);
  return env;
}

/**
 * Захист: демонстраційний режим не можна випадково увімкнути на робочому сервері
 * з реальними ключами Shopify. Демо завжди працює з окремою локальною базою (PGlite)
 * і ніколи не обходить авторизацію маршрутів /app.
 */
export function assertSafeConfiguration(env: AppEnv): void {
  if (
    env.DEMO_MODE &&
    env.NODE_ENV === "production" &&
    env.shopifyConfigured
  ) {
    throw new Error(
      "DEMO_MODE=true заборонено разом із ключами Shopify у production. " +
        "Розгорніть демо окремим сервісом без SHOPIFY_API_SECRET.",
    );
  }
  if (env.DEMO_MODE && env.DEMO_PASSWORD && !env.SESSION_SECRET) {
    throw new Error("Для DEMO_PASSWORD потрібен SESSION_SECRET (випадковий рядок ≥ 32 символів).");
  }
  if (env.SESSION_SECRET && env.SESSION_SECRET.length < 32) {
    throw new Error("SESSION_SECRET має містити щонайменше 32 символи.");
  }
}

export function getEnv(): AppEnv {
  if (!cached) cached = readEnv();
  return cached;
}

/** Лише для тестів. */
export function resetEnvCache(): void {
  cached = null;
}
