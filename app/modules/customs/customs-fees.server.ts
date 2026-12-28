/**
 * Хто може сплачувати мито за країнами (довідник Nova Post, GET /dictionary/customs-fees/{code}): фонове оновлення, збережена
 * відповідь і рішення для конкретного відправлення.
 *
 * Лише читання: у кабінеті нічого не змінюється, накладні не створюються. Запитує довідник лише фонове правило
 * (autoconfig, customsPayer) — перевірка перед створенням і саме створення накладної беруть збережену відповідь і на
 * мережу не чекають. Немає відповіді для країни → діє умова з налаштувань (DDP) з позначкою «не підтверджено».
 */
import { and, asc, count, desc, eq, gte, isNotNull } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { countryRules, orders } from "~/db/schema";
import { requirePermission } from "~/domain/permissions";
import { NOVA_POST_ENDPOINTS, NovaPostClient, isTransientGatewayMessage, type FetchLike } from "~/integrations/carriers/nova-post/client.server";
import {
  convertRoundedUp,
  customsLimitCurrency,
  decideCustomsPayer,
  parseCustomsFees,
  type CustomsFeesEntry,
  type CustomsFeesSnapshot,
  type CustomsPayerDecision,
} from "~/integrations/carriers/nova-post/customs-fees";
import { CarrierError, type Incoterm, type Money } from "~/integrations/carriers/types";
import { getEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import { todayKyiv } from "~/lib/periods";
import { rateFor } from "~/modules/fx/rate-for.server";
import { readAppState, writeAppState, type AppStateSlot } from "~/modules/settings/app-state.server";
import { getSetting } from "~/modules/settings/settings.server";
import type { AppMode, ServiceContext } from "~/server/types";

/** Стан не залежить від магазину: довідник — про країни, а не про замовлення. */
const CUSTOMS_FEES_SLOT: AppStateSlot = { key: "state.nova_post_customs_fees", format: 1, shop: null };

const DAY_MS = 24 * 60 * 60 * 1000;
/** Відповідь, молодша за добу, не перепитується. */
export const CUSTOMS_FEES_TTL_MS = DAY_MS;
/** Запитів довідника за один запуск — щонайбільше стільки країн (решта — наступним запуском). */
export const CUSTOMS_FEES_MAX_COUNTRIES = 40;
/** Стільки відмов поспіль означає, що методу на сервері немає чи сервер не працює. */
const CUSTOMS_FEES_MISSING_LIMIT = 3;
/** Країни замовлень — за стільки останніх днів. */
export const CUSTOMS_FEES_ORDERS_WINDOW_DAYS = 90;
const COUNTRY_CODE = /^[A-Z]{2}$/;

/** Збережені відповіді довідника (час кожної — countries[код].at) або null, якщо їх ще немає. */
export async function loadCustomsFees(db: DbOrTx): Promise<CustomsFeesSnapshot | null> {
  const saved = await readAppState<CustomsFeesSnapshot>(db, CUSTOMS_FEES_SLOT);
  return saved && saved.data && typeof saved.data.countries === "object" && saved.data.countries !== null ? saved.data : null;
}

const entryOf = (snapshot: CustomsFeesSnapshot | null, country: string) =>
  snapshot && Object.hasOwn(snapshot.countries, country) ? (snapshot.countries[country] ?? null) : null;

// --- Рішення для відправлення ---

export interface CustomsPayerInput {
  /** Умова поставки з налаштувань власника. */
  configured: Incoterm;
  /** Країна одержувача (ISO 3166-1 alpha-2). */
  country: string;
  /** Більша з двох сум: інвойс чи оголошена вартість (валюта замовлення). */
  value: Money;
  mode: AppMode;
  now: Date;
}

/**
 * Рішення «хто платить мито» для країни й вартості: збережена відповідь довідника + таблиця decideCustomsPayer. Одне місце для
 * накладної, перевірки перед створенням і розрахунку в Checkout. Лише читання бази, без мережі.
 */
export async function resolveCustomsPayer(db: DbOrTx, input: CustomsPayerInput): Promise<CustomsPayerDecision> {
  const country = input.country.trim().toUpperCase();
  const entry = entryOf(await loadCustomsFees(db), country);
  const limitCurrency = customsLimitCurrency(country);
  // Курс потрібен лише для порівняння з межею довідника.
  const compare = input.configured === "DDP" && entry?.status === "ok" && entry.active && entry.max !== null;
  return decideCustomsPayer({
    configured: input.configured,
    country,
    value: input.value,
    entry,
    valueInCountryCurrency: compare && limitCurrency ? await inCurrency(db, input.value, limitCurrency, input) : null,
  });
}

/** Сума у валюті країни через гривню за курсами застосунку (угору); немає курсу → null (межа лишиться неперевіреною). */
async function inCurrency(db: DbOrTx, value: Money, target: string, at: Pick<CustomsPayerInput, "mode" | "now">): Promise<Money | null> {
  if (value.currency === target) return value;
  const date = todayKyiv(at.now);
  const from = await rateFor(db, value.currency, date, { mode: at.mode });
  const to = await rateFor(db, target, date, { mode: at.mode });
  if (!from.ok || !to.ok || from.scaled <= 0n || to.scaled <= 0n) return null;
  return { amount: convertRoundedUp(value.amount, from.scaled, to.scaled), currency: target };
}

// --- Оновлення довідника (фонове правило) ---

export interface CustomsFeesDeps {
  apiKey?: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

export interface CustomsFeesRefresh {
  /**
   * updated — усі потрібні країни опитано; fresh — усі відповіді молодші за добу (запитів не було); partial — частина країн
   * лишилася (зупинка або понад межу запуску); unavailable — жодної відповіді; not_configured — немає ключа Nova Post.
   */
  state: "updated" | "fresh" | "partial" | "unavailable" | "not_configured";
  /** Скільки країн опитано цим запуском. */
  checked: number;
  /** Коди країн за збереженими відповідями: платити може відправник / лише одержувач / відповіді немає. */
  senderPays: string[];
  recipientPays: string[];
  unknown: string[];
}

/** Країни, для яких потрібна відповідь: спершу з замовлень (найчастіші), потім решта дозволених правилами країн. */
async function relevantCountries(db: DbOrTx, now: Date): Promise<string[]> {
  const byOrders = await db
    .select({ code: orders.shipCountryCode })
    .from(orders)
    .where(
      and(
        gte(orders.placedAt, new Date(now.getTime() - CUSTOMS_FEES_ORDERS_WINDOW_DAYS * DAY_MS)),
        eq(orders.shopifyTest, false),
        isNotNull(orders.shipCountryCode),
      ),
    )
    .groupBy(orders.shipCountryCode)
    .orderBy(desc(count()), asc(orders.shipCountryCode));
  const byRules = await db
    .select({ code: countryRules.countryCode })
    .from(countryRules)
    .where(eq(countryRules.shippingEnabled, true))
    .orderBy(asc(countryRules.countryCode));
  // Відправлення всередині країни відправника митниці не проходять.
  const domestic = (await getSetting(db, "shipper")).countryCode.trim().toUpperCase();
  const codes = [...byOrders, ...byRules].map((r) => (r.code ?? "").trim().toUpperCase());
  return [...new Set(codes)].filter((c) => COUNTRY_CODE.test(c) && c !== domestic);
}

/** Відповідь за суттю (дозвіл чи «налаштування немає»); unavailable — ні. */
const isAnswer = (e: CustomsFeesEntry | null): boolean => e?.status === "ok" || e?.status === "no_setting";

type Asked = { entry: CustomsFeesEntry; down?: true } | { stop: true; http: number | null };

/** Один запит довідника. Ключ, ліміт запитів, збій сервера чи мережі → зупинка: наступні країни дали б те саме. */
async function askCountry(client: NovaPostClient, code: string): Promise<Asked> {
  try {
    const res = await client.request<unknown>("GET", `/dictionary/customs-fees/${code}`);
    if (res.status === 200) {
      const parsed = parseCustomsFees(res.body);
      return { entry: parsed ? { status: "ok", ...parsed } : { status: "unavailable", http: 200 } };
    }
    // 422/400 шлюзу про профіль клієнта чи внутрішню помилку (сторінка API errors) — не відповідь про країну.
    const gateway = isTransientGatewayMessage(res.errorText) || /cid profile not found/i.test(res.errorText ?? "");
    if ([401, 403, 408, 429].includes(res.status)) return { stop: true, http: res.status };
    // Помилка сервера може стосуватися лише цієї країни — решту все одно питаємо (зупинка — після кількох поспіль).
    if (gateway || res.status >= 500) return { entry: { status: "unavailable", http: res.status }, down: true };
    return { entry: res.status === 422 ? { status: "no_setting" } : { status: "unavailable", http: res.status } };
  } catch (e) {
    if (e instanceof CarrierError) return { stop: true, http: null };
    throw e;
  }
}

/**
 * Оновлює збережений довідник. Послідовно, лише GET, ≤ 40 країн: спершу ті, про які відповіді ще не було, далі найдавніші.
 * Часткова відповідь доповнює попередню; збій ніколи не стирає вже отриманих даних. У журнал — лише коди станів і кількості.
 */
export async function refreshCustomsFees(
  ctx: Pick<ServiceContext, "mode" | "db" | "actor" | "now">,
  deps: CustomsFeesDeps = {},
): Promise<CustomsFeesRefresh> {
  requirePermission(ctx.actor, "settings.manage");
  const env = ctx.mode === "production" ? getEnv() : null;
  const apiKey = deps.apiKey ?? env?.NOVA_POSHTA_API_KEY;
  const now = ctx.now();
  const previous = await loadCustomsFees(ctx.db);
  const countries = await relevantCountries(ctx.db, now);
  const result = (state: CustomsFeesRefresh["state"], checked: number, snapshot: CustomsFeesSnapshot | null): CustomsFeesRefresh => {
    const pays = (c: string) => {
      const e = entryOf(snapshot, c);
      return e?.status === "ok" ? (e.active ? "sender" : "recipient") : "unknown";
    };
    return {
      state,
      checked,
      senderPays: countries.filter((c) => pays(c) === "sender"),
      recipientPays: countries.filter((c) => pays(c) === "recipient"),
      unknown: countries.filter((c) => pays(c) === "unknown"),
    };
  };
  if (!apiKey) return result("not_configured", 0, previous);

  const answeredAt = (c: string): number => {
    const e = entryOf(previous, c);
    return e && isAnswer(e) ? Date.parse(e.at) || 0 : 0;
  };
  // Спершу ті, про які ще нічого не відповіли; серед них — ті, яких ще не питали: країна з постійною відмовою не стає в чергу першою.
  const triedAt = (code: string) => Date.parse(entryOf(previous, code)?.at ?? "") || 0;
  const due = countries
    .filter((c) => now.getTime() - answeredAt(c) >= CUSTOMS_FEES_TTL_MS)
    .sort((a, b) => answeredAt(a) - answeredAt(b) || triedAt(a) - triedAt(b));
  if (due.length === 0) return result("fresh", 0, previous);

  const baseUrl = deps.baseUrl ?? env?.NOVA_POSHTA_API_BASE ?? NOVA_POST_ENDPOINTS.ua;
  const ownIsWorld = baseUrl.replace(/\/+$/, "") === NOVA_POST_ENDPOINTS.world;
  let client = new NovaPostClient({ apiKey, baseUrl, fetch: deps.fetch });
  let endpoint: CustomsFeesSnapshot["endpoint"] = ownIsWorld ? "world" : "ua";

  const received: CustomsFeesSnapshot["countries"] = {};
  let checked = 0;
  let stopped: number | null | undefined;
  // Відмови поспіль (404 чи помилка сервера): одна — лише про ту країну; кілька — метод відсутній або сервер не працює.
  let failedInRow: string[] = [];
  let downInRow = false;
  const everAnswered = Object.values(previous?.countries ?? {}).some(isAnswer);
  const notFound = (a: Awaited<ReturnType<typeof askCountry>>) => "entry" in a && a.entry.status === "unavailable" && a.entry.http === 404;
  for (const code of due.slice(0, CUSTOMS_FEES_MAX_COUNTRIES)) {
    let asked = await askCountry(client, code);
    // Документація називає ендпоінтом цього методу api.novapost.com; на api.novaposhta.ua його може не бути (404).
    if (notFound(asked) && !ownIsWorld && endpoint === "ua" && checked === failedInRow.length) {
      const world = new NovaPostClient({ apiKey, baseUrl: NOVA_POST_ENDPOINTS.world, fetch: deps.fetch });
      const other = await askCountry(world, code);
      if (!notFound(other)) {
        asked = other;
        client = world;
        endpoint = "world";
      }
    }
    if ("stop" in asked) {
      stopped = asked.http;
      break;
    }
    const down = "down" in asked && asked.down === true;
    if (down || notFound(asked)) {
      failedInRow.push(code);
      downInRow ||= down;
      // Самі лише 404 не зупиняють, якщо метод колись уже відповідав: це країни без даних.
      const methodMissing = !everAnswered && !Object.values(received).some(isAnswer);
      if (failedInRow.length >= CUSTOMS_FEES_MISSING_LIMIT && (downInRow || methodMissing)) {
        stopped = asked.entry.status === "unavailable" ? asked.entry.http : null;
        break;
      }
    } else {
      failedInRow = [];
      downInRow = false;
    }
    checked += 1;
    // Попередня відповідь по суті цінніша за «зараз не відповіло».
    if (isAnswer(asked.entry) || !isAnswer(entryOf(previous, code))) received[code] = { ...asked.entry, at: now.toISOString() };
  }

  // Метод відсутній або сервер не працює — ці відмови не про країни: не запам'ятовуємо, спитаємо знову.
  if (stopped !== undefined && failedInRow.length >= CUSTOMS_FEES_MISSING_LIMIT) {
    for (const code of failedInRow) delete received[code];
    checked -= failedInRow.length - 1;
  }
  const answers = Object.values(received).filter(isAnswer).length;
  const snapshot: CustomsFeesSnapshot = {
    countries: { ...previous?.countries, ...received },
    endpoint: answers > 0 || !previous ? endpoint : previous.endpoint,
  };
  if (Object.keys(received).length > 0) await writeAppState(ctx.db, CUSTOMS_FEES_SLOT, snapshot, { now, actorId: ctx.actor.id });
  // Щоденне оновлення теж ділиться на частини, але «не всі країни» — лише поки про якусь відповіді ще не було: учорашня діє.
  const unasked = due.slice(CUSTOMS_FEES_MAX_COUNTRIES).some((c) => answeredAt(c) === 0);
  const complete = stopped === undefined && !unasked;
  const state = answers === 0 && (stopped !== undefined || !everAnswered) ? "unavailable" : complete ? "updated" : "partial";
  logger.info("customs_fees.refreshed", { state, checked, answers, due: due.length, endpoint, ...(stopped !== undefined ? { stoppedHttp: stopped } : {}) });
  return result(state, checked, snapshot);
}
