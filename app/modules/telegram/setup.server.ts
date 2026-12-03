/**
 * Етап 8 (S8-1B): підключення Telegram-бота (сторінка «Telegram», лише власник — docs/stage8-design.md §5.1, §6, §7, §12).
 *
 * connectTelegramBot: getMe (T65, ім'я бота для посилання t.me/<бот> — T110) → setWebhook(<адреса>/telegram/webhook,
 * secret_token = HMAC від токена — T24, allowed_updates [message, callback_query] — T21, max_connections 4 — T20,
 * drop_pending_updates — T23: лише при першому підключенні або зміні адреси вебхука; повторне підключення тієї самої
 * адреси, напр. після заміни токена, не скидає до 24 год оновлень, що чекають у Telegram — T8, D10) → setMyCommands
 * (область all_private_chats, мови uk / ru → uk, en і типова → en — T57, T58,
 * T87) → setMyDescription / setMyShortDescription (T89) → messenger_channel_state + audit «telegram.connected».
 * disconnectTelegramBot: deleteWebhook(drop_pending_updates false) → стан очищено + audit «telegram.disconnected».
 * telegramStatus: стан без значення токена; за запитом власника — живу перевірку getWebhookInfo (T30–T32: лише кількість
 * оновлень у черзі й час останньої помилки — текст помилки Telegram не показується й не зберігається).
 *
 * Токен — ЛИШЕ змінна середовища TELEGRAM_BOT_TOKEN: не потрапляє в базу, журнал аудиту, помилки й відповіді.
 * Помилки Telegram → DomainError з ключами bot.telegram.setup.* (i18n bot-telegram.ts) і кодом (api_401, timeout …),
 * без тексту Telegram.
 */
import { eq } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { messengerChannelState } from "~/db/schema";
import { ForbiddenError, requirePermission, type Actor } from "~/domain/permissions";
import { translate } from "~/i18n";
import type { Locale } from "~/i18n/types";
import {
  createTelegramClient,
  TelegramApiError,
  withFloodRetry,
  type FloodRetryOptions,
  type TelegramBotClient,
} from "~/integrations/telegram/client.server";
import { TELEGRAM_LIMITS, TELEGRAM_TRANSPORT_LIMITS } from "~/integrations/telegram/limits";
import { webhookSecretFor } from "~/integrations/telegram/secret.server";
import type { BotCommand } from "~/integrations/telegram/types";
import { getEnv } from "~/lib/env.server";
import { DomainError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { writeAudit } from "~/modules/audit/audit.server";
import type { ServiceContext } from "~/server/types";

/** Шлях маршруту app/routes/telegram-webhook.tsx (app/routes.ts: "telegram/webhook"). */
export const TELEGRAM_WEBHOOK_PATH = "/telegram/webhook";

/** §5.1: лише особисті повідомлення й натискання кнопок (T21). */
export const TELEGRAM_ALLOWED_UPDATES = ["message", "callback_query"] as const;

/** §7: команди меню (T56: малі латинські літери; /start, /help, /settings — глобальні, T103). Опис — bot.telegram.cmd.*. */
export const TELEGRAM_BOT_COMMANDS = [
  "start",
  "menu",
  "orders",
  "find",
  "problems",
  "waybills",
  "stock",
  "production",
  "finance",
  "notifications",
  "settings",
  "lang",
  "help",
  "cancel",
  "logout",
] as const;
export type TelegramBotCommand = (typeof TELEGRAM_BOT_COMMANDS)[number];

/**
 * Мови списку команд і описів: T87 — language_code (ISO 639-1); без нього — для всіх, для чиєї мови немає окремого
 * списку (T58). §7: мова бота uk / ru → uk, інакше en.
 */
const BOT_LANGUAGES: ReadonlyArray<{ languageCode: string | null; locale: Locale }> = [
  { languageCode: "uk", locale: "uk" },
  { languageCode: "ru", locale: "uk" },
  { languageCode: "en", locale: "en" },
  { languageCode: null, locale: "en" },
];

/** Формат імені бота в messenger_channel_state (CHECK; T116: 5–32 символи). */
const BOT_USERNAME_RE = /^[A-Za-z0-9_]{5,64}$/;
/** Формат коду помилки в messenger_channel_state.last_error_code (CHECK resultCodeChk). */
const ERROR_CODE_RE = /^[a-z][A-Za-z0-9_.]{0,79}$/;
/** Помилка доставки вебхука, старша за 24 год, — історія (T8: оновлення зберігаються не довше 24 год). */
const DELIVERY_ERROR_RECENT_MS = 24 * 60 * 60 * 1000;

/** Токен бота із середовища (без пробілів на краях) або null. Значення НІКОЛИ не повертається на сторінку. */
export function telegramBotToken(): string | null {
  const token = getEnv().TELEGRAM_BOT_TOKEN?.trim();
  return token ? token : null;
}

/** Залежності для тестів: токен (замість середовища), фабрика клієнта, політика 429, годинник. */
export interface TelegramSetupDeps extends FloodRetryOptions {
  token?: string | null;
  createClient?: (token: string) => TelegramBotClient;
}

/** Підключення / відключення / жива перевірка — лише власник (settings.manage І роль owner). */
function assertOwner(actor: Actor): void {
  requirePermission(actor, "settings.manage");
  if (actor.role !== "owner") throw new ForbiddenError("settings.manage");
}

function tokenFor(deps: TelegramSetupDeps): string | null {
  if (deps.token !== undefined) return deps.token ? deps.token.trim() || null : null;
  return telegramBotToken();
}

/**
 * Адреса вебхука з публічної адреси застосунку: лише https (T146), без облікових даних, шляху, параметрів і фрагмента;
 * порт — 443, 80, 88 або 8443 (T26). Переадресацій Telegram не підтримує (T133) — адреса має вести прямо на сервер.
 */
export function telegramWebhookUrl(publicUrl: string): string {
  let url: URL;
  try {
    url = new URL(publicUrl.trim());
  } catch {
    throw new DomainError("bot.telegram.setup.httpsRequired", 400);
  }
  const port = url.port === "" ? 443 : Number(url.port);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    (url.pathname !== "/" && url.pathname !== "") ||
    !TELEGRAM_LIMITS.webhookPorts.includes(port)
  ) {
    throw new DomainError("bot.telegram.setup.httpsRequired", 400);
  }
  return `${url.origin}${TELEGRAM_WEBHOOK_PATH}`;
}

/** Список команд мовою інтерфейсу (T56: опис 1–256 символів). */
export function telegramBotCommands(locale: Locale): BotCommand[] {
  return TELEGRAM_BOT_COMMANDS.map((command) => ({ command, description: translate(locale, `bot.telegram.cmd.${command}`) }));
}

const safeCode = (code: string): string => (ERROR_CODE_RE.test(code) ? code : "error");

/** Код збою виклику Telegram для стану й попереджень (без тексту Telegram). */
function codeOf(e: unknown): string {
  return e instanceof TelegramApiError ? safeCode(e.code) : "error";
}

/** Збій Telegram → DomainError з ключем bot.telegram.setup.* і кодом (текст Telegram не показується). */
function setupError(step: "getMe" | "setWebhook" | "deleteWebhook", e: unknown): unknown {
  if (!(e instanceof TelegramApiError)) return e;
  const code = safeCode(e.code);
  if (e.retryAfter !== undefined) return new DomainError("bot.telegram.setup.rateLimited", 429, { seconds: Math.ceil(e.retryAfter), code });
  if (code === "timeout" || code === "network" || /^(api|http)_5\d\d$/.test(code)) return new DomainError("bot.telegram.setup.unreachable", 502, { code });
  if (step === "getMe" && code !== "invalid_response") return new DomainError("bot.telegram.setup.tokenRejected", 400, { code });
  if (step === "setWebhook") return new DomainError("bot.telegram.setup.webhookFailed", 502, { code });
  if (step === "deleteWebhook") return new DomainError("bot.telegram.setup.disconnectFailed", 502, { code });
  return new DomainError("bot.telegram.setup.failed", 502, { code });
}

type ChannelStatePatch = Partial<Omit<typeof messengerChannelState.$inferInsert, "channel">>;

/** Створює або оновлює рядок стану каналу telegram. */
async function upsertState(db: DbOrTx, patch: ChannelStatePatch, now: Date): Promise<void> {
  await db
    .insert(messengerChannelState)
    .values({ channel: "telegram", ...patch, updatedAt: now })
    .onConflictDoUpdate({ target: messengerChannelState.channel, set: { ...patch, updatedAt: now } });
}

/** Код невдалої спроби — у стан (для сторінки); збій запису не підміняє початкову помилку. */
async function recordFailure(ctx: ServiceContext, code: string): Promise<void> {
  const now = ctx.now();
  try {
    await upsertState(ctx.db, { lastCheckAt: now, lastErrorCode: safeCode(code) }, now);
  } catch (e) {
    logger.error("telegram.state_write_failed", { error: e });
  }
}

export interface TelegramSetupWarning {
  step: "commands" | "description" | "shortDescription";
  /** Ключ i18n (bot-telegram.ts) з параметром {code}. */
  key: string;
  code: string;
}

export interface TelegramConnectResult {
  botUsername: string;
  webhookUrl: string;
  /** T122: true — бота можна додавати в групи (рекомендовано вимкнути в @BotFather /setjoingroups); null — невідомо. */
  canJoinGroups: boolean | null;
  /** Бот підключено, але меню команд / опис не оновлено (бот працює). */
  warnings: TelegramSetupWarning[];
}

/**
 * Підключення бота (власник): перевірка токена, вебхук, команди, опис, стан і журнал. Повторне підключення безпечне
 * (setWebhook замінює попередній; стан оновлюється; оновлення, що чекають, скидаються лише для нової адреси).
 */
export async function connectTelegramBot(
  ctx: ServiceContext,
  input: { publicUrl: string },
  deps: TelegramSetupDeps = {},
): Promise<TelegramConnectResult> {
  assertOwner(ctx.actor);
  const token = tokenFor(deps);
  if (!token) throw new DomainError("bot.telegram.setup.noToken", 409);
  const webhookUrl = telegramWebhookUrl(input.publicUrl);
  const client = (deps.createClient ?? createTelegramClient)(token);
  const retry = <T>(fn: () => Promise<T>) => withFloodRetry(fn, deps);

  let me: Awaited<ReturnType<TelegramBotClient["getMe"]>>;
  try {
    me = await retry(() => client.getMe());
  } catch (e) {
    await recordFailure(ctx, codeOf(e));
    throw setupError("getMe", e);
  }
  const botUsername = me.username ?? "";
  if (!BOT_USERNAME_RE.test(botUsername)) {
    await recordFailure(ctx, "no_username");
    throw new DomainError("bot.telegram.setup.noUsername", 502);
  }

  // Черга оновлень у Telegram скидається лише при першому підключенні (або після відключення) і при зміні адреси (D10).
  const [previous] = await ctx.db
    .select({ webhookUrl: messengerChannelState.webhookUrl })
    .from(messengerChannelState)
    .where(eq(messengerChannelState.channel, "telegram"));
  const dropPendingUpdates = previous?.webhookUrl !== webhookUrl;
  try {
    await retry(() =>
      client.setWebhook({
        url: webhookUrl,
        secret_token: webhookSecretFor(token),
        allowed_updates: [...TELEGRAM_ALLOWED_UPDATES],
        max_connections: TELEGRAM_TRANSPORT_LIMITS.webhookMaxConnections,
        drop_pending_updates: dropPendingUpdates,
      }),
    );
  } catch (e) {
    await recordFailure(ctx, codeOf(e));
    throw setupError("setWebhook", e);
  }

  // Команди й опис: збій не скасовує підключення (вебхук уже працює) — попередження для сторінки.
  const warnings: TelegramSetupWarning[] = [];
  const optional = async (step: TelegramSetupWarning["step"], fn: () => Promise<unknown>) => {
    if (warnings.some((w) => w.step === step)) return;
    try {
      await retry(fn);
    } catch (e) {
      if (!(e instanceof TelegramApiError)) throw e;
      warnings.push({ step, key: `bot.telegram.setup.warning.${step}`, code: codeOf(e) });
    }
  };
  for (const { languageCode, locale } of BOT_LANGUAGES) {
    const language = languageCode ? { language_code: languageCode } : {};
    await optional("commands", () => client.setMyCommands({ commands: telegramBotCommands(locale), scope: { type: "all_private_chats" }, ...language }));
    await optional("description", () => client.setMyDescription({ description: translate(locale, "bot.telegram.description"), ...language }));
    await optional("shortDescription", () =>
      client.setMyShortDescription({ short_description: translate(locale, "bot.telegram.shortDescription"), ...language }),
    );
  }

  const now = ctx.now();
  const actor = ctx.actor;
  await ctx.db.transaction(async (tx) => {
    await upsertState(
      tx,
      {
        botUsername,
        webhookUrl,
        connectedAt: now,
        connectedBy: actor.id,
        lastCheckAt: now,
        lastErrorCode: warnings[0]?.code ?? null,
      },
      now,
    );
    // Без токена й секрету: лише ім'я бота, хост вебхука й кроки з попередженнями.
    await writeAudit(tx, actor, "telegram.connected", { type: "messenger_channel", id: "telegram" }, {
      bot: botUsername,
      webhookHost: new URL(webhookUrl).host,
      warnings: warnings.map((w) => w.step),
    });
  });

  return { botUsername, webhookUrl, canJoinGroups: me.can_join_groups ?? null, warnings };
}

/**
 * Відключення бота (власник): deleteWebhook без скидання черги оновлень (T23) і очищення стану. Без токена (змінну
 * вже прибрано) — лише очищення стану (вебхук без токена все одно відповідає 404).
 */
export async function disconnectTelegramBot(ctx: ServiceContext, deps: TelegramSetupDeps = {}): Promise<{ webhookRemoved: boolean }> {
  assertOwner(ctx.actor);
  const token = tokenFor(deps);
  let webhookRemoved = false;
  if (token) {
    const client = (deps.createClient ?? createTelegramClient)(token);
    try {
      await withFloodRetry(() => client.deleteWebhook({ drop_pending_updates: false }), deps);
      webhookRemoved = true;
    } catch (e) {
      await recordFailure(ctx, codeOf(e));
      throw setupError("deleteWebhook", e);
    }
  }
  const now = ctx.now();
  const actor = ctx.actor;
  await ctx.db.transaction(async (tx) => {
    await upsertState(
      tx,
      { botUsername: null, webhookUrl: null, connectedAt: null, connectedBy: null, lastCheckAt: now, lastErrorCode: null },
      now,
    );
    await writeAudit(tx, actor, "telegram.disconnected", { type: "messenger_channel", id: "telegram" }, { webhookRemoved });
  });
  return { webhookRemoved };
}

/** Результат живої перевірки getWebhookInfo (без тексту помилки Telegram). */
export interface TelegramLiveCheck {
  /** Telegram має адресу вебхука (порожня url — вебхук не встановлено, T30). */
  webhookSet: boolean;
  /** Адреса вебхука в Telegram збігається з адресою підключення. */
  webhookMatches: boolean;
  /** T31: оновлень у черзі доставки. */
  pendingUpdateCount: number;
  /** T31: час останньої помилки доставки (текст — ні). */
  lastDeliveryErrorAt: Date | null;
  /**
   * null — гаразд; webhook_not_set | webhook_mismatch | webhook_delivery_failed (помилка доставки за останні 24 год) |
   * код збою запиту (api_401, timeout …).
   */
  code: string | null;
}

export interface TelegramStatus {
  /** Чи задано TELEGRAM_BOT_TOKEN (значення — ніколи). */
  tokenConfigured: boolean;
  connected: boolean;
  botUsername: string | null;
  webhookUrl: string | null;
  connectedAt: Date | null;
  lastErrorCode: string | null;
  checkedAt: Date | null;
  /** Лише з { live: true } (власник) і за наявності токена. */
  live: TelegramLiveCheck | null;
}

/** Ключ i18n і параметри для коду стану / помилки (сторінка «Telegram»). */
export function telegramStatusMessage(code: string): { key: string; params: Record<string, string> } {
  if (code === "webhook_not_set" || code === "webhook_mismatch" || code === "webhook_delivery_failed" || code === "no_username") {
    return { key: `bot.telegram.status.${code}`, params: {} };
  }
  return { key: "bot.telegram.status.apiError", params: { code } };
}

/**
 * Стан бота. Основні поля — будь-якому користувачу застосунку (без секретів і персональних даних: ім'я бота, адреса
 * вебхука застосунку, код останньої помилки). live: true — запит getWebhookInfo, лише власник; результат оновлює
 * last_check_at / last_error_code.
 */
export async function telegramStatus(
  ctx: ServiceContext,
  opts: { live?: boolean } = {},
  deps: TelegramSetupDeps = {},
): Promise<TelegramStatus> {
  if (opts.live) assertOwner(ctx.actor);
  const token = tokenFor(deps);
  const [row] = await ctx.db.select().from(messengerChannelState).where(eq(messengerChannelState.channel, "telegram"));
  const status: TelegramStatus = {
    tokenConfigured: token !== null,
    connected: Boolean(row?.connectedAt && row.webhookUrl),
    botUsername: row?.botUsername ?? null,
    webhookUrl: row?.webhookUrl ?? null,
    connectedAt: row?.connectedAt ?? null,
    lastErrorCode: row?.lastErrorCode ?? null,
    checkedAt: row?.lastCheckAt ?? null,
    live: null,
  };
  if (!opts.live || !token) return status;

  const now = ctx.now();
  let live: TelegramLiveCheck;
  try {
    const client = (deps.createClient ?? createTelegramClient)(token);
    const info = await withFloodRetry(() => client.getWebhookInfo(), deps);
    const webhookSet = info.url !== "";
    const webhookMatches = webhookSet && status.webhookUrl !== null && info.url === status.webhookUrl;
    const lastDeliveryErrorAt = info.last_error_date ? new Date(info.last_error_date * 1000) : null;
    const recentError = lastDeliveryErrorAt !== null && now.getTime() - lastDeliveryErrorAt.getTime() <= DELIVERY_ERROR_RECENT_MS;
    live = {
      webhookSet,
      webhookMatches,
      pendingUpdateCount: info.pending_update_count,
      lastDeliveryErrorAt,
      code: !webhookSet ? "webhook_not_set" : !webhookMatches ? "webhook_mismatch" : recentError ? "webhook_delivery_failed" : null,
    };
  } catch (e) {
    if (!(e instanceof TelegramApiError)) throw e;
    live = { webhookSet: false, webhookMatches: false, pendingUpdateCount: 0, lastDeliveryErrorAt: null, code: codeOf(e) };
  }
  await upsertState(ctx.db, { lastCheckAt: now, lastErrorCode: live.code }, now);
  return { ...status, lastErrorCode: live.code, checkedAt: now, live };
}
