/**
 * Автоматичне заповнення налаштувань: виконує правила (types.ts) по черзі, кожне — ізольовано (збій одного не зупиняє інших),
 * і зберігає звіт для власника («Налаштування → Готовність до запуску»). Лише робочий режим: у демо зовнішніх джерел немає.
 *
 * Пам'ять (`memory`): позначки того, що правило вже заповнило. Значення, яке власник після цього змінив або очистив, правило
 * вдруге не чіпає. Звіт і пам'ять — state.autoconfig (app-state.server.ts), прив'язані до магазину: після переходу на інший
 * магазин правила виконуються заново.
 *
 * Журнал — лише id правила, стан і кількості (без персональних даних).
 */
import { runtimeErrorLogFields } from "~/db/client.server";
import type { AdminGraphql } from "~/integrations/shopify/admin-client.server";
import { logger } from "~/lib/logger.server";
import { readAppState, writeAppState, type AppStateSlot } from "~/modules/settings/app-state.server";
import { boundShop } from "~/modules/shopify-sync/store-binding.server";
import type { ServiceContext } from "~/server/types";
import { AUTOCONFIG_INTERVAL_MS, AUTOCONFIG_RETRY_MS, AUTOCONFIG_TICK_MS } from "./jobs";
import {
  AUTO_CHANGES_LIMIT,
  AUTO_RULES,
  type AutoChange,
  type AutoRuleId,
  type AutoRuleOutcome,
  type AutoRuleResult,
} from "./types";

/** Версія форми state.autoconfig. */
export const AUTOCONFIG_STATE_FORMAT = 1;

export interface AutoConfigState {
  finishedAt: string;
  /** Версія застосунку, з якою виконано ВСІ правила; null — прохід цієї версії ще не завершено. */
  build: string | null;
  results: AutoRuleResult[];
  changes: AutoChange[];
  memory: Partial<Record<AutoRuleId, string[]>>;
}

/** Пам'ять одного правила. */
export interface AutoRuleMemory {
  has(token: string): boolean;
  add(...tokens: string[]): void;
}

export interface AutoRuleContext {
  svc: ServiceContext;
  memory: AutoRuleMemory;
  /** Прив'язаний магазин (null — демо й тести без магазину). */
  shop: string | null;
  /** Admin API цього магазину (лише читання); null — недоступний (немає магазину). */
  admin: (() => Promise<AdminGraphql>) | null;
}

export type AutoRule = (ctx: AutoRuleContext) => Promise<AutoRuleOutcome>;
export type AutoRuleSet = Readonly<Record<AutoRuleId, AutoRule>>;

/** Захист стану: пам'ять правила не більша за це (каталог — сотні варіантів, по кілька полів). */
export const AUTO_MEMORY_LIMIT = 10_000;

const slotFor = (shop: string | null): AppStateSlot => ({ key: "state.autoconfig", format: AUTOCONFIG_STATE_FORMAT, shop });

async function shopOf(ctx: Pick<ServiceContext, "db" | "mode">): Promise<string | null> {
  return ctx.mode === "production" ? await boundShop(ctx.db) : null;
}

/** Останній звіт (або null — ще не запускалося для цього магазину). */
export async function loadAutoConfigState(ctx: Pick<ServiceContext, "db" | "mode">): Promise<AutoConfigState | null> {
  const row = await readAppState<AutoConfigState>(ctx.db, slotFor(await shopOf(ctx)));
  return row?.data ?? null;
}

/**
 * Правила, які справді чекають виконання: не виконувалися, застосунок оновлено (версія — в кожного правила окремо: прохід,
 * який зупинили посередині, продовжується з решти правил), минув інтервал або пауза після невдачі.
 */
export function dueAutoRules(state: AutoConfigState | null, now: Date, build: string | null): AutoRuleId[] {
  return AUTO_RULES.filter((id) => autoRuleDue(state?.results.find((r) => r.id === id), now, build));
}

function autoRuleDue(result: AutoRuleResult | undefined, now: Date, build: string | null): boolean {
  if (!result || (result.build ?? null) !== build) return true;
  const misses = result.misses ?? 0;
  const pause = misses === 0 ? AUTOCONFIG_INTERVAL_MS : AUTOCONFIG_RETRY_MS[Math.min(misses, AUTOCONFIG_RETRY_MS.length) - 1]!;
  // Перевірка — раз на годину, трохи раніше за межу теж підходить: інакше година очікування ставала б двома.
  return now.getTime() - Date.parse(result.at) >= pause - AUTOCONFIG_TICK_MS / 10;
}

export interface AutoConfigRunOptions {
  /** Коміт застосунку, що виконує прохід. */
  build?: string | null;
  /** Лише ці правила (решта результатів лишається з попереднього проходу); не передано — усі. */
  only?: readonly AutoRuleId[];
  /** Клієнт Admin API магазину (робочий режим: defaultAdmin — лише прив'язаний магазин). */
  admin?: (shop: string) => Promise<AdminGraphql>;
}

/**
 * Прохід правил (виклик — лише з фонового завдання: два одночасні проходи затерли б пам'ять одне одного). Стан
 * зберігається після КОЖНОГО правила: якщо процес зупинять посередині, уже заповнене лишається в пам'яті й вдруге не
 * заповнюється. Робочий режим без прив'язаного магазину — нічого не робиться (null): стан належав би невідомо якому магазину.
 */
export async function runAutoConfigRules(ctx: ServiceContext, rules: AutoRuleSet, opts: AutoConfigRunOptions = {}): Promise<AutoConfigState | null> {
  const shop = await shopOf(ctx);
  if (ctx.mode === "production" && !shop) return null;
  const slot = slotFor(shop);
  const previous = (await readAppState<AutoConfigState>(ctx.db, slot))?.data ?? null;
  const memory: Partial<Record<AutoRuleId, string[]>> = { ...(previous?.memory ?? {}) };
  let changes = previous?.changes ?? [];
  const results = new Map<AutoRuleId, AutoRuleResult>((previous?.results ?? []).map((r) => [r.id, r]));
  const build = opts.build ?? null;
  const adminFor = opts.admin;
  const admin = shop && adminFor ? () => adminFor(shop) : null;
  const snapshot = (at: string): AutoConfigState => {
    const list = ordered(results);
    const complete = list.length === AUTO_RULES.length && list.every((r) => (r.build ?? null) === build);
    return { finishedAt: at, build: complete ? build : null, results: list, changes, memory };
  };
  let state = snapshot(ctx.now().toISOString());

  for (const id of AUTO_RULES) {
    if (opts.only && !opts.only.includes(id)) continue;
    const tokens = new Set(memory[id] ?? []);
    const outcome = await runRule(id, rules[id], {
      svc: ctx,
      shop,
      admin,
      memory: {
        has: (t) => tokens.has(t),
        add: (...list) => {
          for (const t of list) {
            if (tokens.size < AUTO_MEMORY_LIMIT) tokens.add(t);
            else logger.warn("autoconfig.memory_full", { rule: id });
          }
        },
      },
    });
    const at = ctx.now().toISOString();
    const missed = outcome.state === "failed" || outcome.state === "waiting";
    results.set(id, { id, at, build, ...outcome, ...(missed ? { misses: (results.get(id)?.misses ?? 0) + 1 } : {}) });
    if (outcome.state === "applied") changes = [{ rule: id, at, params: outcome.params ?? {} }, ...changes].slice(0, AUTO_CHANGES_LIMIT);
    memory[id] = [...tokens];
    state = snapshot(at);
    // Пам'ять важливіша за перелік змін: без неї правило могло б повернути значення, яке власник свідомо очистив.
    const meta = { now: ctx.now(), actorId: ctx.actor.id };
    if (!(await writeAppState(ctx.db, slot, state, meta)) && !(await writeAppState(ctx.db, slot, { ...state, changes: [] }, meta))) {
      logger.error("autoconfig.state_not_saved", { rule: id });
    }
  }
  logger.info("autoconfig.finished", Object.fromEntries(state.results.map((r) => [r.id, r.state])));
  return state;
}

function ordered(results: ReadonlyMap<AutoRuleId, AutoRuleResult>): AutoRuleResult[] {
  return AUTO_RULES.flatMap((id) => results.get(id) ?? []);
}

async function runRule(id: AutoRuleId, rule: AutoRule, ctx: AutoRuleContext): Promise<AutoRuleOutcome> {
  try {
    return await rule(ctx);
  } catch (e) {
    logger.warn("autoconfig.rule_failed", { rule: id, ...runtimeErrorLogFields(e) });
    return { state: "failed" };
  }
}
