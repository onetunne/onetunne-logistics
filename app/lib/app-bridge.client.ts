/**
 * Етап 7 (S7-4): безпечний типізований доступ до App Bridge (`window.shopify`) — Sidekick (Launch API), наміри
 * (intents) і інструменти сторінки (Tools API). docs/stage7-design.md §3, §6, §10.
 *
 * Лише клієнт: файл `.client.ts` — у серверній збірці React Router усі експорти стають `undefined`, тож викликати їх
 * можна ЛИШЕ в ефектах і обробниках подій (не під час рендеру). У демо App Bridge немає → усі функції повертають
 * null / false (кнопка «Запитати Sidekick» не показується, наміри й інструменти не реєструються).
 *
 * Типи — власні мінімальні структурні (сумісні з @shopify/app-bridge-types 0.7.5 `ShopifyGlobal`: sidekick, intents,
 * tools — перевіряє tests/stage7/client/app-bridge.test.ts): об'єкт від Shopify перевіряється під час виконання, а не
 * вважається завжди присутнім (у типах App Bridge `shopify` оголошено як завжди визначений).
 */
import { SIDEKICK_LIMITS } from "~/modules/commands/limits";

/** Shopify Launch API (https://shopify.dev/docs/api/app-home/latest/apis/user-interface-and-interactions/sidekick-api.md). */
export interface SidekickApiLike {
  /** Чи доступний Sidekick застосунку в цьому магазині (може відхилитися — тоді «недоступний»). */
  isEnabled(): Promise<boolean>;
  /** Відкриває Sidekick і надсилає повідомлення як питання людини; відмова — помилка з префіксом `sidekick.launch:`. */
  launch(request: { message: string } | string): Promise<{ id: string }>;
}

/** Запит наміру (shopify.intents.request.value). */
export interface IntentRequestLike {
  action: string;
  type: string;
  value?: unknown;
  data?: { [key: string]: unknown };
}

export interface IntentsApiLike {
  request: {
    readonly value: IntentRequestLike | null;
    subscribe(callback: (value: IntentRequestLike | null) => void): () => void;
  };
  /** Є лише всередині потоку наміру. */
  response?: {
    ok(data?: { [key: string]: unknown }): Promise<void>;
    closed(): Promise<void>;
  };
}

export type ToolHandlerLike = (input: Record<string, any>) => Record<string, any> | Promise<Record<string, any>>;

/** shopify.tools (https://shopify.dev/docs/api/app-home/latest/apis/user-interface-and-interactions/tools-api.md). */
export interface ToolsApiLike {
  register(name: string, handler: ToolHandlerLike): (() => void) | void;
  unregister?(name: string): void;
}

export interface AppBridgeLike {
  ready?: Promise<void>;
  sidekick?: SidekickApiLike;
  intents?: IntentsApiLike;
  tools?: ToolsApiLike;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isFn = (v: unknown): v is (...args: never[]) => unknown => typeof v === "function";

/** `window.shopify`, якщо App Bridge завантажено (вбудований застосунок); на сервері й у демо — null. */
export function getAppBridge(): AppBridgeLike | null {
  if (typeof window === "undefined") return null;
  const value = (window as unknown as { shopify?: unknown }).shopify;
  return isObject(value) ? (value as AppBridgeLike) : null;
}

/** Дочекатися готовності App Bridge (shopify.ready), якщо він є; помилка готовності не зупиняє виклик. */
export async function appBridgeReady(): Promise<AppBridgeLike | null> {
  const bridge = getAppBridge();
  if (!bridge) return null;
  try {
    if (bridge.ready && isFn((bridge.ready as Promise<void>).then)) await bridge.ready;
  } catch {
    // Немає готовності — працюємо з тим, що є (кожна функція нижче ще раз перевіряє наявність методів).
  }
  return bridge;
}

/** Sidekick API з обома потрібними методами або null. */
export function getSidekick(): SidekickApiLike | null {
  const sidekick = getAppBridge()?.sidekick;
  return isObject(sidekick) && isFn(sidekick.isEnabled) && isFn(sidekick.launch) ? (sidekick as SidekickApiLike) : null;
}

/**
 * Чи можна показати кнопку «Запитати Sidekick»: `shopify.sidekick` є і `await isEnabled()` повернув саме true.
 * Будь-яка помилка або інше значення — false (Shopify: «treat a rejection as unavailable»).
 */
export async function isSidekickEnabled(): Promise<boolean> {
  await appBridgeReady();
  const sidekick = getSidekick();
  if (!sidekick) return false;
  try {
    return (await sidekick.isEnabled()) === true;
  } catch {
    return false;
  }
}

/** Префікс помилки, коли Shopify відмовився надіслати повідомлення (перевірка вмісту). */
export const SIDEKICK_LAUNCH_ERROR_PREFIX = "sidekick.launch:";
const REASON_MAX_CHARS = 200;

export type LaunchOutcome =
  | { status: "sent" }
  /** Shopify відмовився (помилка `sidekick.launch:` — причина з тексту Shopify, обрізана, в один рядок). */
  | { status: "refused"; reason: string }
  /** Невідома помилка: повідомлення МОГЛО бути надіслане — повторно не надсилаємо. */
  | { status: "uncertain" }
  /** Sidekick недоступний або повідомлення порожнє / задовге (виклику не було). */
  | { status: "unavailable" };

/**
 * Надіслати питання в Sidekick (лише з дії людини — клік). Рівно один виклик `launch`, БЕЗ повторів: помилка
 * `sidekick.launch:` → refused (показується людині), будь-яка інша → uncertain («могло бути надіслано»).
 */
export async function launchSidekick(message: string): Promise<LaunchOutcome> {
  const sidekick = getSidekick();
  const text = message.trim();
  if (!sidekick || text.length === 0 || text.length > SIDEKICK_LIMITS.launchMessageMaxChars) return { status: "unavailable" };
  try {
    await sidekick.launch({ message: text });
    return { status: "sent" };
  } catch (error) {
    const raw = isObject(error) && typeof error.message === "string" ? error.message : typeof error === "string" ? error : "";
    if (raw.startsWith(SIDEKICK_LAUNCH_ERROR_PREFIX)) {
      const reason = raw.slice(SIDEKICK_LAUNCH_ERROR_PREFIX.length).replace(/\s+/g, " ").trim().slice(0, REASON_MAX_CHARS);
      return { status: "refused", reason };
    }
    return { status: "uncertain" };
  }
}

/** shopify.intents з `request.value` і `request.subscribe` або null. */
export function getIntents(): IntentsApiLike | null {
  const intents = getAppBridge()?.intents;
  if (!isObject(intents) || !isObject(intents.request)) return null;
  return isFn((intents.request as { subscribe?: unknown }).subscribe) ? (intents as IntentsApiLike) : null;
}

/** shopify.tools з `register` або null. */
export function getTools(): ToolsApiLike | null {
  const tools = getAppBridge()?.tools;
  return isObject(tools) && isFn(tools.register) ? (tools as ToolsApiLike) : null;
}
