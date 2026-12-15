/**
 * Етап 8 (S8-1B): вебхук Telegram → конверт ядра (docs/stage8-design.md §5.1, §6).
 *
 * parseTelegramUpdate (чиста функція): Update (zod, лише потрібні поля — integrations/telegram/types.ts) → InboundEnvelope:
 * - message.text, що починається з «/команда» (T104: латиниця, цифри, «_», ≤ 32 символи; «@ІмяБота» відкидається, назва —
 *   нижнім регістром): /start [параметр] → start (T112: deep link дає «/start <параметр>»), інші → command;
 *   інший текст → text; voice → voice (розпізнавання мовлення не підключено); будь-який інший вміст → unsupported;
 * - callback_query → callback (data, id; messageId — лише для доступного повідомлення: InaccessibleMessage (date = 0, T46)
 *   і message_id 0 (T38) → null, тобто «не редагувати»); без data (T44: game_short_name) → unsupported;
 * - edited_message (T13), інші типи оновлень і повідомлення без відправника (T38) / від ботів (T137) → null (ігнор).
 * Адреса — id чату (для callback — чат повідомлення з кнопкою; без повідомлення — id користувача, особистий чат).
 *
 * handleTelegramWebhook (маршрут POST /telegram/webhook): лише POST (405) → Content-Length ≤ 64 КБ (413; не число — 400)
 * → секрет X-Telegram-Bot-Api-Secret-Token ДО читання тіла (401: без розбору, без бази, без ядра — лише лічильник у
 * журналі логера без даних запиту) → тіло ≤ 64 КБ потоком (413) → JSON (400) → конверт (null → 200) → залежності ядра
 * (null — робоче середовище без DATABASE_URL → 404; збій середовища → 503, Telegram повторить — T17) → processInbound.
 * Вимкнений власником бот (telegram.enabled = false) — НЕ 404: оновлення обробляє ядро (рішення ведучого, §5.1).
 * Ядро не записало оновлення в журнал (InboundNotRecordedError — збій бази ДО рядка журналу; нічого не оброблено й не
 * надіслано) → 503: Telegram повторить доставку (T17), а повтор після запису відсіче дедуплікація update_id (D9).
 * Те саме оновлення ще обробляється (InboundResult.retryLater: рядок журналу без finished_at, молодший за
 * INBOUND_RECLAIM_AFTER_MS — паралельна повторна доставка або щойно впала перша обробка) → 503: Telegram повторить, і
 * повтор або побачить завершену обробку (200, нічого не робимо), або оброблятиме оновлення знову (перша спроба впала).
 * Інакше після запису оновлення — 200 (і коли ядро потім кинуло помилку: журнал без даних запиту), щоб Telegram не
 * повторював оновлення без кінця; повтор доставки відсікає дедуплікація update_id у журналі ядра (T9). Відповіді вебхука
 * методом (T33) не використовуються — ядро доставляє дії транспортом (deps.transport).
 */
import { runtimeErrorLogFields } from "~/db/client.server";
import { TELEGRAM_TRANSPORT_LIMITS } from "~/integrations/telegram/limits";
import { createTelegramClient } from "~/integrations/telegram/client.server";
import { TELEGRAM_SECRET_HEADER, verifyWebhookSecret } from "~/integrations/telegram/secret.server";
import { telegramUpdateSchema, type ParsedTelegramUser } from "~/integrations/telegram/types";
import { getEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import type { CoreDeps } from "~/modules/messenger/core.server";
import { InboundNotRecordedError } from "~/modules/messenger/errors.server";
import type { InboundEnvelope, InboundEvent, InboundResult, InboundSender } from "~/modules/messenger/types";
import type { ServiceContext } from "~/server/types";
import { TelegramTransport } from "./transport.server";

// ---------------------------------------------------------------------------------------------------------------
// Розбір оновлення
// ---------------------------------------------------------------------------------------------------------------

/** T104 / T56: «/команда[@бот][ аргументи]». Невалідна назва (кирилиця, > 32 символів) → звичайний текст. */
const COMMAND_RE = /^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]{1,64})?(?:\s+([\s\S]*))?$/;
const CHAT_TYPES = new Set(["private", "group", "supergroup", "channel"]);
/** IETF-тег мови (language_code, T36) — лише правдоподібний формат. */
const LANGUAGE_TAG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8}){0,3}$/;
/** Найдовша мітка відправника (CHECK messenger_links.label: 1–64 символи). */
const LABEL_MAX_CHARS = 64;

function textEvent(text: string): InboundEvent {
  const m = COMMAND_RE.exec(text);
  if (!m) return { kind: "text", text };
  const command = m[1]!.toLowerCase();
  const args = (m[2] ?? "").trim();
  if (command === "start") return { kind: "start", payload: args === "" ? null : args };
  return { kind: "command", command, args };
}

function chatTypeOf(type: string): InboundEnvelope["chatType"] {
  return CHAT_TYPES.has(type) ? (type as InboundEnvelope["chatType"]) : "other";
}

/** «@username» або ім'я (без керівних символів, ≤ 64 символи) — лише для списку прив'язок власника. */
function senderOf(user: ParsedTelegramUser): InboundSender {
  const raw = user.username ? `@${user.username}` : (user.first_name ?? "");
  const clean = raw.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
  const language = user.language_code?.trim() ?? "";
  return {
    externalId: String(user.id),
    label: clean ? Array.from(clean).slice(0, LABEL_MAX_CHARS).join("") : null,
    languageCode: LANGUAGE_TAG_RE.test(language) ? language : null,
  };
}

type Classified = { envelope: InboundEnvelope; reason: "ok" } | { envelope: null; reason: "invalid" | "ignored" };

function classifyUpdate(json: unknown, receivedAt: Date): Classified {
  const parsed = telegramUpdateSchema.safeParse(json);
  if (!parsed.success) return { envelope: null, reason: "invalid" };
  const update = parsed.data;
  const base = { channel: "telegram" as const, updateId: update.update_id, receivedAt };

  if (update.message) {
    const m = update.message;
    if (!m.from || m.from.is_bot === true) return { envelope: null, reason: "ignored" };
    const event: InboundEvent =
      typeof m.text === "string" ? textEvent(m.text) : m.voice ? { kind: "voice", durationSec: m.voice.duration } : { kind: "unsupported" };
    return {
      reason: "ok",
      envelope: { ...base, address: String(m.chat.id), chatType: chatTypeOf(m.chat.type), sender: senderOf(m.from), event },
    };
  }

  if (update.callback_query) {
    const q = update.callback_query;
    if (q.from.is_bot === true) return { envelope: null, reason: "ignored" };
    const msg = q.message;
    const editable = msg !== undefined && msg.message_id > 0 && msg.date !== 0;
    const event: InboundEvent =
      typeof q.data === "string" && q.data.length > 0
        ? { kind: "callback", data: q.data, callbackId: q.id, messageId: editable ? msg.message_id : null }
        : { kind: "unsupported" };
    return {
      reason: "ok",
      envelope: {
        ...base,
        // Без повідомлення (T45: inline_message_id) — особистий чат користувача.
        address: String(msg ? msg.chat.id : q.from.id),
        chatType: msg ? chatTypeOf(msg.chat.type) : "private",
        sender: senderOf(q.from),
        event,
      },
    };
  }

  return { envelope: null, reason: "ignored" };
}

/** Оновлення Telegram (розібраний JSON) → конверт ядра; null — оновлення не обробляється (ігнор). */
export function parseTelegramUpdate(json: unknown, receivedAt: Date = new Date()): InboundEnvelope | null {
  return classifyUpdate(json, receivedAt).envelope;
}

// ---------------------------------------------------------------------------------------------------------------
// Обробник вебхука
// ---------------------------------------------------------------------------------------------------------------

export const TELEGRAM_WEBHOOK_MAX_BODY_BYTES = TELEGRAM_TRANSPORT_LIMITS.webhookMaxBodyBytes;

export interface TelegramWebhookDeps {
  /** Токен бота (маршрут перевірив, що він є): лише для перевірки секрету. */
  token: string;
  /** Залежності ядра; null — середовище не налаштовано (немає DATABASE_URL → 404). Вимкнений бот — справа ядра. */
  loadDeps: () => Promise<CoreDeps | null>;
  /** Ядро (у маршруті — processInbound з messenger/core.server.ts; тести підставляють підробку). */
  processInbound: (deps: CoreDeps, envelope: InboundEnvelope) => Promise<InboundResult>;
  now?: () => Date;
}

const empty = (status: number, headers?: Record<string, string>) => new Response(null, { status, headers });

/** Лічильник запитів без правильного секрету (лише число в журналі логера; без даних запиту). */
let unauthorizedCount = 0;

function countUnauthorized(): void {
  unauthorizedCount += 1;
  // 1, 2, 4, 8, … — журнал не переповнюється під час перебору.
  if ((unauthorizedCount & (unauthorizedCount - 1)) === 0) logger.warn("telegram.webhook_unauthorized", { total: unauthorizedCount });
}

/** Тіло з межею незалежно від Content-Length; потік обривається на першому байті понад межу. null — завелике. */
async function readBodyLimited(request: Request, limit: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export async function handleTelegramWebhook(request: Request, deps: TelegramWebhookDeps): Promise<Response> {
  if (request.method !== "POST") return empty(405, { Allow: "POST" });

  const length = request.headers.get("Content-Length");
  if (length !== null) {
    if (!/^\d{1,12}$/.test(length.trim())) return empty(400);
    if (Number(length) > TELEGRAM_WEBHOOK_MAX_BODY_BYTES) return empty(413);
  }

  // Секрет — ДО читання й розбору тіла: чужий запит не доходить ні до бази, ні до ядра.
  if (!verifyWebhookSecret(request.headers.get(TELEGRAM_SECRET_HEADER), deps.token)) {
    countUnauthorized();
    return empty(401);
  }

  const raw = await readBodyLimited(request, TELEGRAM_WEBHOOK_MAX_BODY_BYTES);
  if (raw === null) return empty(413);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return empty(400);
  }

  const classified = classifyUpdate(json, (deps.now ?? (() => new Date()))());
  if (!classified.envelope) {
    if (classified.reason === "invalid") logger.warn("telegram.update_unrecognized", {});
    return empty(200);
  }

  let coreDeps: CoreDeps | null;
  try {
    coreDeps = await deps.loadDeps();
  } catch (e) {
    // Ядро не запускалося — Telegram повторить оновлення пізніше (T17), нічого не втрачено.
    logger.error("telegram.webhook_unavailable", { error: e });
    return empty(503);
  }
  if (!coreDeps) return empty(404);

  try {
    const result = await deps.processInbound(coreDeps, classified.envelope);
    if (result.retryLater) return empty(503);
  } catch (e) {
    if (e instanceof InboundNotRecordedError) {
      // Нічого не записано й не оброблено — Telegram повторить (T17); лише тип / код причини, без даних запиту.
      logger.error("telegram.webhook_not_recorded", { event: classified.envelope.event.kind, ...runtimeErrorLogFields(e.cause) });
      return empty(503);
    }
    logger.error("telegram.webhook_core_failed", { error: e, event: classified.envelope.event.kind });
  }
  return empty(200);
}

// ---------------------------------------------------------------------------------------------------------------
// Залежності ядра для маршруту
// ---------------------------------------------------------------------------------------------------------------

/**
 * CoreDeps для вебхука: DEMO_MODE → демо-середовище (PGlite, вигадані дані); інакше — робоче (потрібен DATABASE_URL;
 * без нього → null). Політику власника telegram.enabled обробляє ядро (рішення ведучого, §5.1): вимкнений бот
 * лише відповідає прив'язаним чатам «вимкнено власником» — без 404, щоб Telegram не повторював оновлення. Актор контексту —
 * системний: ядро замінює його прив'язаним користувачем із поточними правами. Транспорт — справжній Bot API.
 */
export async function loadTelegramCoreDeps(token: string): Promise<CoreDeps | null> {
  const env = getEnv();
  let ctx: ServiceContext;
  if (env.DEMO_MODE) {
    const { demoServiceContext, getDemoRuntime } = await import("~/server/demo-runtime.server");
    ctx = demoServiceContext(await getDemoRuntime());
  } else {
    if (!env.DATABASE_URL) return null;
    const { getProductionRuntime, productionServiceContext } = await import("~/server/production-runtime.server");
    ctx = productionServiceContext(await getProductionRuntime());
  }
  return { ctx, transport: new TelegramTransport(createTelegramClient(token)), ownerIds: env.ownerShopifyUserIds };
}
