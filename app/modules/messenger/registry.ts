/**
 * Етап 8 (S8-1A): реєстр екранів, дій і кроків «насоса» демо месенджер-бота (docs/stage8-design.md §3, §11).
 *
 * Екрани (розділи) і дії реєструє ЛИШЕ screens/index.server.ts (registerBuiltinScreens) з файлів-реєстрів пакетів
 * (screens/orders-registry.server.ts — S8-2A, warehouse-registry.server.ts — S8-2B, notify-registry.server.ts — S8-3).
 * Простір імен екрана — унікальний (той самий, що в даних кнопок, callbacks.ts); "cf" зарезервовано для підтверджень.
 * Повторна реєстрація іншого об'єкта з тим самим ключем — помилка програміста (два пакети претендують на один розділ);
 * { replace: true } — лише для тестів (підміна справжнього екрана вигаданим).
 *
 * Чистий модуль (без бази й мережі).
 */
import type { ServiceContext } from "~/server/types";
import { NS } from "./callbacks";
import { ACTION_NAME_RE } from "./constants";
import type { ActionDefinition, MessengerTransport, Screen } from "./types";

/** Простір імен екрана (той самий шаблон, що в callbacks.ts). */
const NS_RE = /^[a-z]{1,4}$/;
/** Назва кроку насоса (для журналу логера). */
const PUMP_NAME_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

const screens = new Map<string, Screen>();
const actions = new Map<string, ActionDefinition>();
const pumpSteps = new Map<string, PumpStep>();

export interface RegisterOptions {
  /** Лише для тестів: замінити вже зареєстрований об'єкт. */
  replace?: boolean;
}

export function registerScreen(screen: Screen, opts: RegisterOptions = {}): void {
  if (!NS_RE.test(screen.ns)) throw new Error(`messenger: invalid screen namespace "${screen.ns}"`);
  if (screen.ns === NS.confirm) throw new Error(`messenger: namespace "${NS.confirm}" is reserved for confirmations`);
  const existing = screens.get(screen.ns);
  if (existing && existing !== screen && !opts.replace) throw new Error(`messenger: screen "${screen.ns}" is already registered`);
  screens.set(screen.ns, screen);
}

/** Лише для тестів: прибрати екран. */
export function unregisterScreen(ns: string): boolean {
  return screens.delete(ns);
}

export function getScreen(ns: string): Screen | undefined {
  return screens.get(ns);
}

export function listScreens(): Screen[] {
  return [...screens.values()];
}

// Дії з різними типами payload зберігаються як ActionDefinition<Record<string, unknown>>: parse() — єдиний вхід
// payload (zod усередині дії), тож звуження типу безпечне.
export function registerAction<P extends Record<string, unknown>>(def: ActionDefinition<P>, opts: RegisterOptions = {}): void {
  if (!ACTION_NAME_RE.test(def.name)) throw new Error(`messenger: invalid action name "${def.name}"`);
  const stored = def as unknown as ActionDefinition;
  const existing = actions.get(def.name);
  if (existing && existing !== stored && !opts.replace) throw new Error(`messenger: action "${def.name}" is already registered`);
  actions.set(def.name, stored);
}

/** Лише для тестів: прибрати дію. */
export function unregisterAction(name: string): boolean {
  return actions.delete(name);
}

export function getAction(name: string): ActionDefinition | undefined {
  return actions.get(name);
}

export function listActions(): ActionDefinition[] {
  return [...actions.values()];
}

/** Чи потребує дія підтвердження людиною (типово — так; false лише для важкого читання). */
export function actionNeedsConfirmation(def: Pick<ActionDefinition, "confirm">): boolean {
  return def.confirm !== false;
}

// ---------------------------------------------------------------------------------------------------------------
// «Насос» демо (pump.server.ts): кроки, що просувають фонову роботу без обробника черги (сповіщення S8-3,
// масові операції S8-2A). Кожен крок обмежує себе сам і повертає кількість виконаних одиниць роботи (0 — нічого).
// ---------------------------------------------------------------------------------------------------------------

/** Залежності кроку насоса — ті самі, що CoreDeps ядра (core.server.ts). */
export interface PumpDeps {
  ctx: ServiceContext;
  transport: MessengerTransport;
  ownerIds: ReadonlySet<string>;
}

export type PumpStep = (deps: PumpDeps) => Promise<number>;

export function registerPumpStep(name: string, step: PumpStep, opts: RegisterOptions = {}): void {
  if (!PUMP_NAME_RE.test(name)) throw new Error(`messenger: invalid pump step name "${name}"`);
  const existing = pumpSteps.get(name);
  if (existing && existing !== step && !opts.replace) throw new Error(`messenger: pump step "${name}" is already registered`);
  pumpSteps.set(name, step);
}

/** Лише для тестів. */
export function unregisterPumpStep(name: string): boolean {
  return pumpSteps.delete(name);
}

export function listPumpSteps(): Array<{ name: string; step: PumpStep }> {
  return [...pumpSteps.entries()].map(([name, step]) => ({ name, step }));
}
