/**
 * «Налаштування → Готовність до запуску» (лише власник): ЄДИНИЙ перелік того, що залишилось вирішити людині перед першою
 * реальною накладною й щоденною роботою. Лише читання бази: жодних змін і жодних запитів до Shopify, Nova Post чи Telegram
 * (відповіді Nova Post — останні збережені: звірка, читання кабінету, відстеження, довідник мита).
 *
 * todo — ЛИШЕ те, що справді зупиняє накладну або роботу й чого застосунок не може зробити сам. Правила ті самі, що
 * блокують накладну: обов'язкові поля відправника — missingSenderFields (sender-fields.ts), HS-код Nova Post — 8–10
 * цифр (mapping.ts), номер виробника для ЄС — customs.manufacturerConfirmed (real-data.ts), адреса реєстрації —
 * REGISTRATION_ADDRESS_COUNTRIES, коробка — внутрішні габарити (real-data.ts; вага тари потрібна лише тоді, коли посилку
 * не зважують).
 *
 * Без персональних даних і секретів: лише кількості, стани, назви полів, домен магазину й номер відділення відправника
 * (не номер договору, не ключі, не значення змінних середовища).
 */
import { carrierFailure, REVIEW_OK_SHARE } from "~/modules/carrier-review/review-verdicts";
import { and, count, desc, eq, gte, inArray, isNotNull, isNull, sql, type SQL, notInArray } from "drizzle-orm";
import { MYSTERY_RULE_KEY } from "~/modules/packaging/box-rules";
import { isMysteryBox } from "~/modules/products/mystery-box";
import { hsRuleVariantIds } from "~/modules/products/hs-rule.server";
import {
  auditLog,
  countryRules,
  jobs,
  messengerLinks,
  orders,
  packagingMaterials,
  productVariants,
  products,
  shopInstallations,
  shopifySessions,
  staffMembers,
  webhookEvents,
} from "~/db/schema";
import { getEnv } from "~/lib/env.server";
import { customsLimitCurrency, decideCustomsPayer, type CustomsFeesSnapshot } from "~/integrations/carriers/nova-post/customs-fees";
import {
  EU_COUNTRY_CODES,
  NOVA_POST_CODE,
  NOVA_POST_DIVISION_NUMBER_PATTERN,
  REGISTRATION_ADDRESS_COUNTRIES,
} from "~/integrations/carriers/nova-post/mapping";
import { loadBackupStatus } from "~/modules/backup/status.server";
import { loadCabinetState } from "~/modules/carrier-review/cabinet-state.server";
import type { ReviewCount } from "~/modules/carrier-review/nova-post-review";
import type { SavedWaybillReview } from "~/modules/carrier-review/review-state.server";
import { loadCustomsFees } from "~/modules/customs/customs-fees.server";
import { getInventoryOpeningStatus } from "~/modules/inventory/opening.server";
import { BOX_KINDS } from "~/modules/packaging/box-selection";
import { classifyCatalog } from "~/modules/products/wheelie-bar-material.server";
import { hasScope } from "~/modules/rates/carrier-service.server";
import { loadSettings } from "~/modules/settings/settings.server";
import { boundShop, storeNeedsSwitch } from "~/modules/shopify-sync/store-binding.server";
import { webhookConfigKey, webhookSubscriptionStatus } from "~/modules/shopify-sync/webhook-subscriptions.server";
import { telegramStatus } from "~/modules/telegram/setup.server";
import { loadTrackingSource } from "~/modules/tracking/source-state.server";
import type { RequestContext } from "~/server/types";
import { READINESS_STATES, type ReadinessState } from "./sections";
import { missingSenderFields } from "./sender-fields";

export * from "./sections";

/**
 * Пункти за групами (порядок показу) і стани, які кожен пункт може мати. Текст — i18n
 * `readiness.<group>.<item>.title` і `readiness.<group>.<item>.<state>` (тест: tests/pages/launch-readiness.test.ts).
 */
export const READINESS_CHECKS = {
  shopify: {
    store: ["ok", "todo", "na"],
    access: ["ok", "todo", "na"],
    scopes: ["ok", "todo", "na"],
    webhooks: ["ok", "todo", "na"],
    sync: ["ok", "todo", "na"],
    customerData: ["ok", "todo", "info", "na"],
    trackingPush: ["ok", "todo", "info", "na"],
  },
  sender: {
    fields: ["ok", "todo"],
    division: ["ok", "todo", "api", "na"],
  },
  carrier: {
    apiKey: ["ok", "todo", "na"],
    connection: ["ok", "todo", "api", "na"],
    payer: ["ok", "todo", "na"],
    tracking: ["ok", "todo", "api", "info", "na"],
    duplicates: ["ok", "api", "na"],
    shipments: ["ok", "later", "na"],
  },
  customs: {
    terms: ["info"],
    manufacturer: ["ok", "todo", "info"],
    registrationAddress: ["ok", "todo", "info"],
    countries: ["ok", "todo", "info"],
  },
  products: {
    customs: ["ok", "todo", "optional", "info"],
    hsLength: ["ok", "todo"],
    dimensions: ["ok", "optional"],
  },
  packaging: {
    boxes: ["ok", "todo", "optional"],
  },
  warehouse: {
    inventory: ["ok", "optional"],
  },
  telegram: {
    bot: ["ok", "todo", "na"],
    owner: ["ok", "todo"],
    staff: ["ok", "optional", "info"],
  },
  operations: {
    automation: ["info"],
    monitoring: ["ok", "optional"],
    backup: ["ok", "optional"],
  },
} as const satisfies Record<string, Record<string, readonly ReadinessState[]>>;

/**
 * Пункти, текст стану яких залежить від причини (`params.reason`): ключ `readiness.<group>.<item>.<state>.<reason>`.
 */
export const READINESS_REASONS = {
  "carrier.connection.api": ["unknown", "failed"],
  "carrier.connection.todo": ["refused"],
  "carrier.payer.todo": ["sender", "third"],
  "carrier.tracking.api": ["never", "not_found"],
  "carrier.duplicates.api": ["never", "stale", "unmatched"],
  "customs.terms.info": ["dap", "ddp", "pending"],
  "customs.countries.info": ["none", "disabled"],
  "products.customs.info": ["none", "auto"],
  "products.hsLength.todo": ["length", "ten"],
  "packaging.boxes.optional": ["rule", "mystery", "size"],
  "warehouse.inventory.optional": ["closed", "partial"],
  "telegram.bot.todo": ["disabled", "no_token", "not_connected"],
  "operations.backup.optional": ["never", "stale"],
} as const satisfies Record<string, readonly string[]>;

/**
 * Додаткові речення після основного тексту — лише коли є про що сказати (`item.notes`): ключ
 * `readiness.<group>.<item>.note.<note>`.
 */
export const READINESS_NOTES = {
  "carrier.payer": ["otherPayer"],
  "customs.terms": ["sender", "recipient", "unknown", "limit", "invoice"],
  "customs.manufacturer": ["risk"],
  "customs.registrationAddress": ["risk"],
  "customs.countries": ["disabled"],
  "products.customs": ["weight", "auto"],
  "products.hsLength": ["ten"],
  "operations.automation": ["paused"],
} as const satisfies Record<string, readonly string[]>;
type ReadinessNote = (typeof READINESS_NOTES)[keyof typeof READINESS_NOTES][number];

type Checks = typeof READINESS_CHECKS;
export type ReadinessGroup = keyof Checks;
export const READINESS_GROUPS = Object.keys(READINESS_CHECKS) as ReadinessGroup[];
type ItemOf<G extends ReadinessGroup> = keyof Checks[G] & string;
type StateOf<G extends ReadinessGroup, I extends ItemOf<G>> = Checks[G][I] extends readonly (infer S)[] ? S : never;

export interface ReadinessItem {
  group: ReadinessGroup;
  item: string;
  state: ReadinessState;
  /** Параметри тексту: лише кількості, коди, дати (ISO) і назви — без персональних даних і секретів. */
  params: Record<string, string | number>;
  /** Додаткові речення (READINESS_NOTES), які зараз доречні. */
  notes: ReadinessNote[];
  /** Шлях у застосунку відносно basePath (`settings?tab=sender`, `products?missing=1`) або null. */
  href: string | null;
}

/**
 * Що показує збережена звірка накладних поруч із запитаннями до власника. Окремо від params: назва виробника — дані
 * магазину, тож її бачить лише власник на цій сторінці (не головна, не журнал). Показуємо як є — навіть коли виробник
 * не ви: саме тоді підтверджувати не варто.
 */
export interface ReadinessEvidence {
  /** Виробники з рядків прийнятих накладних (найчастіші) і кількість усіх рядків. */
  producers: ReviewCount[];
  lines: number;
  /** Прийняті накладні до країн, для яких потрібна адреса реєстрації: код країни й кількість. */
  registrationCountries: ReviewCount[];
}

export interface LaunchReadiness {
  items: ReadinessItem[];
  counts: Record<ReadinessState, number>;
  /** null — звірки накладних ще не було або сторінка її не передала. */
  evidence: ReadinessEvidence | null;
  checkedAt: string;
}

/** Вікно «нещодавніх» замовлень для країн (ЄС, адреса реєстрації). */
export const READINESS_ORDERS_WINDOW_DAYS = 90;
/** Дані покупців: перевіряються замовлення за останні N днів; висновок «не передаються» — лише з MIN замовлень. */
export const CUSTOMER_DATA_WINDOW_DAYS = 30;
export const CUSTOMER_DATA_MIN_ORDERS = 3;
/** Скільки країн замовлень і скільки країн у «хто платить мито» показати в переліку (решта — «та ще N»). */
export const READINESS_MAX_COUNTRIES = 15;
export const CUSTOMS_COUNTRIES_SHOWN = 12;
/** Невдалі (dead) завдання синхронізації Shopify за останні N днів. */
export const SYNC_FAILURE_WINDOW_DAYS = 7;
/** Прочитаний кабінет Nova Post доводить, що ключ працює, протягом N днів. */
export const CONNECTION_PROOF_DAYS = 7;
/** Захист від дублів: кабінет читається щодня; 2 години — запас на чергу завдань і повторні спроби. */
export const CABINET_FRESH_HOURS = 26;
/** HS-код для Nova Post — 8–10 цифр; для Канади й Молдови — рівно 10 (mapping.ts; збіг перевіряє тест). */
export const NOVA_POST_MIN_HS_DIGITS = 8;
export const NOVA_POST_MAX_HS_DIGITS = 10;
export const HS_TEN_DIGIT_COUNTRIES: ReadonlySet<string> = new Set(["CA", "MD"]);
/** Скільки виробників із накладних показати поруч із запитанням. */
const EVIDENCE_PRODUCERS = 3;
/** Дані товару для накладної в порядку показу (вага — необов'язкова, якщо посилку зважують). */
const PRODUCT_FIELDS = ["hsCode", "customsDescription", "material", "countryOfOrigin", "weightGrams"] as const;

/** Дозволи Shopify, без яких робочий процес неповний (читання замовлень і товарів, трек-номер у Shopify). */
const REQUIRED_SCOPES: ReadonlyArray<{ scope: string; alternatives: readonly string[] }> = [
  { scope: "read_orders", alternatives: ["read_orders", "write_orders"] },
  { scope: "read_all_orders", alternatives: ["read_all_orders"] },
  { scope: "read_products", alternatives: ["read_products", "write_products"] },
  { scope: "read_inventory", alternatives: ["read_inventory", "write_inventory"] },
  { scope: "write_merchant_managed_fulfillment_orders", alternatives: ["write_merchant_managed_fulfillment_orders"] },
];
const FULFILLMENT_SCOPE = "write_merchant_managed_fulfillment_orders";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Лічильники станів (головна — лише todo). */
export function countReadiness(items: readonly Pick<ReadinessItem, "state">[]): Record<ReadinessState, number> {
  const counts = Object.fromEntries(READINESS_STATES.map((s) => [s, 0])) as Record<ReadinessState, number>;
  for (const i of items) counts[i.state] += 1;
  return counts;
}

class Collector {
  readonly items: ReadinessItem[] = [];
  add<G extends ReadinessGroup, I extends ItemOf<G>>(
    group: G,
    item: I,
    state: StateOf<G, I>,
    params: Record<string, string | number> = {},
    href: string | null = null,
    notes: ReadinessNote[] = [],
  ): void {
    this.items.push({ group, item, state: state as ReadinessState, params, notes, href });
  }
}

const iso = (d: Date | null | undefined): string => (d ? d.toISOString() : "");
const num = (v: unknown): number => Number(v ?? 0) || 0;
/** Коди через кому; понад межу — «+N» (сторінка підставляє назви країн і «та ще N»). */
const listed = (codes: readonly string[], limit: number): string =>
  [...codes.slice(0, limit), ...(codes.length > limit ? [`+${codes.length - limit}`] : [])].join(",");

/** Хто платить мито у звичайному випадку, за країнами (та сама таблиця рішень, що й у накладній). */
function customsPayers(countries: readonly string[], configured: "DAP" | "DDP", fees: CustomsFeesSnapshot | null) {
  const by = { sender: [] as string[], recipient: [] as string[], unknown: [] as string[], limited: false };
  for (const country of countries) {
    const entry = fees && Object.hasOwn(fees.countries, country) ? fees.countries[country]! : null;
    // Вартість 0 — посилка завжди в межах довідника; про дорожчі каже окреме речення (limit).
    const value = { amount: "0.00", currency: customsLimitCurrency(country) ?? "EUR" };
    const d = decideCustomsPayer({ configured, country, value, entry, valueInCountryCurrency: null });
    if (d.reason === "not_confirmed") by.unknown.push(country);
    else (d.payer === "Sender" ? by.sender : by.recipient).push(country);
    if (d.payer === "Sender" && d.limit) by.limited = true;
  }
  return by;
}

async function checkShopify(ctx: RequestContext, c: Collector, pushToShopify: boolean): Promise<void> {
  if (ctx.mode !== "production") {
    for (const item of Object.keys(READINESS_CHECKS.shopify) as ItemOf<"shopify">[]) c.add("shopify", item, "na");
    return;
  }
  const db = ctx.db;
  const now = ctx.now();
  const bound = await boundShop(db);
  const target = ctx.sessionShop ?? bound;
  const needsSwitch = await storeNeedsSwitch(db, ctx.sessionShop);
  if (needsSwitch || !target) c.add("shopify", "store", "todo", { shop: target ?? "—", bound: bound ?? "—" }, "settings?tab=store");
  else c.add("shopify", "store", "ok", { shop: target }, "settings?tab=store");

  const [install] = target ? await db.select().from(shopInstallations).where(eq(shopInstallations.shop, target)) : [];
  const [session] = target
    ? await db
        .select({ id: shopifySessions.id })
        .from(shopifySessions)
        .where(and(eq(shopifySessions.shop, target), eq(shopifySessions.isOnline, false)))
        .limit(1)
    : [];
  c.add("shopify", "access", session && install && !install.uninstalledAt ? "ok" : "todo", {}, "settings?tab=store");

  const scopes = install?.scopes ?? null;
  const missingScopes = REQUIRED_SCOPES.filter((s) => !s.alternatives.some((a) => hasScope(scopes, a))).map((s) => s.scope);
  if (missingScopes.length > 0) c.add("shopify", "scopes", "todo", { scopes: missingScopes.join(", ") }, "shopify");
  else c.add("shopify", "scopes", "ok", {}, "shopify");

  const webhooks = webhookSubscriptionStatus(install ?? null, webhookConfigKey(getEnv().SHOPIFY_APP_URL ?? ""));
  const [lastWebhook] = target
    ? await db.select({ at: sql<Date | null>`max(${webhookEvents.receivedAt})` }).from(webhookEvents).where(eq(webhookEvents.shop, target))
    : [];
  const lastAt = lastWebhook?.at ? new Date(lastWebhook.at) : null;
  if (webhooks.state === "up_to_date" && webhooks.missing.length === 0) c.add("shopify", "webhooks", "ok", { at: iso(lastAt) }, "shopify");
  else c.add("shopify", "webhooks", "todo", { missing: webhooks.missing.length, at: iso(lastAt) }, "shopify");

  const [dead] = await db
    .select({ n: count() })
    .from(jobs)
    .where(and(sql`${jobs.type} like 'shopify.%'`, eq(jobs.status, "dead"), gte(jobs.updatedAt, new Date(now.getTime() - SYNC_FAILURE_WINDOW_DAYS * DAY_MS))));
  const deadJobs = num(dead?.n);
  if (deadJobs > 0) c.add("shopify", "sync", "todo", { count: deadJobs, days: SYNC_FAILURE_WINDOW_DAYS }, "shopify");
  else c.add("shopify", "sync", "ok", { at: iso(install?.productsSyncedAt) }, "shopify");

  // Дані покупців (Protected Customer Data): без доступу Shopify повертає замовлення без адреси доставки.
  const [recent] = await db
    .select({
      n: count(),
      withAddress: sql<number>`count(*) filter (where coalesce(btrim(${orders.shipAddress1}), '') <> '')`.mapWith(Number),
    })
    .from(orders)
    .where(and(gte(orders.placedAt, new Date(now.getTime() - CUSTOMER_DATA_WINDOW_DAYS * DAY_MS)), eq(orders.shopifyTest, false)));
  const recentN = num(recent?.n);
  const withAddress = num(recent?.withAddress);
  if (recentN < CUSTOMER_DATA_MIN_ORDERS) c.add("shopify", "customerData", "info", { count: recentN, days: CUSTOMER_DATA_WINDOW_DAYS }, "orders");
  else if (withAddress === 0) c.add("shopify", "customerData", "todo", { count: recentN, days: CUSTOMER_DATA_WINDOW_DAYS }, "shopify");
  else c.add("shopify", "customerData", "ok", { count: recentN, withAddress, days: CUSTOMER_DATA_WINDOW_DAYS }, "orders");

  if (!pushToShopify) c.add("shopify", "trackingPush", "info", {}, "settings?tab=carriers");
  else if (!hasScope(scopes, FULFILLMENT_SCOPE)) c.add("shopify", "trackingPush", "todo", { scopes: FULFILLMENT_SCOPE }, "shopify");
  else c.add("shopify", "trackingPush", "ok", {}, "settings?tab=carriers");
}

/**
 * Повний перелік (лише читання). Дозвіл перевіряє сторінка: власник (роль owner). saved — збережена звірка накладних
 * (сторінка читає її один раз і передає далі); без неї (головна) кількість ваших справ та сама — від звірки залежать лише
 * «чекаємо» / «готово» й пояснення.
 */
/** Чи продається зараз Mystery Box (для нього потрібна своя коробка — packaging/box-rules.ts). */
async function sellsMysteryBox(db: RequestContext["db"]): Promise<boolean> {
  const rows = await db.select({ title: products.title }).from(products).where(sql`coalesce(${products.status}, 'ACTIVE') = 'ACTIVE' and ${products.title} ilike '%mystery%'`);
  return rows.some((r) => isMysteryBox(r.title));
}

export async function loadLaunchReadiness(ctx: RequestContext, saved: SavedWaybillReview | null = null): Promise<LaunchReadiness> {
  const db = ctx.db;
  const now = ctx.now();
  const { values } = await loadSettings(db);
  const c = new Collector();
  const isProduction = ctx.mode === "production";
  const novaPost = ctx.carriers.get(NOVA_POST_CODE);
  // Nova Post у робочому режимі — завжди (навіть без ключа); у демо — лише якщо перевізника зареєстровано.
  const novaPostRelevant = isProduction || novaPost !== undefined;
  const review = saved?.last?.review ?? null;

  // Нещодавні замовлення за країнами — один запит на всі пункти, що залежать від країни. Код нормалізується (у старих
  // записах трапляється нижній регістр): одна країна = один рядок.
  const since = new Date(now.getTime() - READINESS_ORDERS_WINDOW_DAYS * DAY_MS);
  const perCountry = new Map<string, number>();
  for (const r of await db
    .select({ code: orders.shipCountryCode, n: count() })
    .from(orders)
    .where(and(gte(orders.placedAt, since), eq(orders.shopifyTest, false), isNotNull(orders.shipCountryCode)))
    .groupBy(orders.shipCountryCode)) {
    const code = (r.code ?? "").trim().toUpperCase();
    if (code) perCountry.set(code, (perCountry.get(code) ?? 0) + num(r.n));
  }
  const orderCountries = [...perCountry].map(([code, n]) => ({ code, n })).sort((a, b) => b.n - a.n || a.code.localeCompare(b.code));
  const ordersTo = (codes: ReadonlySet<string>) => orderCountries.reduce((sum, r) => sum + (codes.has(r.code) ? r.n : 0), 0);
  const rules = new Map(
    (await db.select({ code: countryRules.countryCode, enabled: countryRules.shippingEnabled }).from(countryRules)).map((r) => [
      r.code.trim().toUpperCase(),
      r.enabled,
    ]),
  );

  // ---------------------------------------------------------------- Shopify
  await checkShopify(ctx, c, values.tracking.pushToShopify);

  // ---------------------------------------------------------------- відправник
  const shipper = values.shipper;
  const missing = missingSenderFields(shipper, ctx.carriers.getDefault()?.code ?? null);
  if (missing.length > 0) c.add("sender", "fields", "todo", { count: missing.length, fields: missing.join(",") }, "settings?tab=sender");
  else c.add("sender", "fields", "ok", {}, "settings?tab=sender");
  const branch = shipper.carrierBranch.trim();
  if (!novaPostRelevant) c.add("sender", "division", "na");
  else if (shipper.senderDivision) c.add("sender", "division", "ok", { number: shipper.senderDivision.number || shipper.senderDivision.name }, "settings?tab=sender");
  else if (NOVA_POST_DIVISION_NUMBER_PATTERN.test(branch)) c.add("sender", "division", "ok", { number: branch }, "settings?tab=sender");
  // Довідник відділень відкривається з ключем: з ним вибір — за вами, без нього — нема з чого вибирати.
  else c.add("sender", "division", novaPost ? "todo" : "api", {}, "settings?tab=sender");

  // ---------------------------------------------------------------- Nova Post
  if (!novaPostRelevant) {
    for (const item of ["apiKey", "connection", "payer", "tracking", "duplicates"] as const) c.add("carrier", item, "na");
  } else {
    c.add("carrier", "apiKey", novaPost ? "ok" : "todo", {}, "settings?tab=carriers");

    // Чи діє ключ — за найновішим доказом: перевірка підключення, прочитаний кабінет або відмова за ключем (401/403).
    const [check] = await db
      .select({ at: auditLog.createdAt, details: auditLog.details })
      .from(auditLog)
      .where(eq(auditLog.action, "nova_post.connection_check"))
      .orderBy(desc(auditLog.createdAt))
      .limit(1);
    const checkedAt = check?.at.getTime() ?? 0;
    const checkPassed = (check?.details as { authorized?: unknown } | undefined)?.authorized === true;
    const readAt = saved?.last ? Date.parse(saved.last.checkedAt) : 0;
    const readProves = readAt >= now.getTime() - CONNECTION_PROOF_DAYS * DAY_MS;
    const refusal = saved?.failure;
    const works = Math.max(checkPassed ? checkedAt : 0, readProves ? readAt : 0);
    // Відмову ключа адаптер кидає помилкою «auth: …» без HTTP-статусу — розпізнається так само, як на сторінці звірки.
    const refused = refusal && carrierFailure(refusal.status, refusal.error) === "refused" ? Date.parse(refusal.at) : 0;
    const failed = Math.max(checkPassed ? 0 : checkedAt, refused);
    if (works > failed) c.add("carrier", "connection", "ok", { at: iso(new Date(works)) }, "settings?tab=carriers");
    else if (refused > 0 && refused === failed) c.add("carrier", "connection", "todo", { reason: "refused", at: iso(new Date(refused)) }, "settings?tab=carriers");
    else {
      const params: ReadinessItem["params"] = failed > 0 ? { reason: "failed", at: iso(new Date(failed)) } : { reason: "unknown" };
      c.add("carrier", "connection", "api", params, "settings?tab=carriers");
    }

    // Без номера договору Nova Post мовчки оформлює готівку («will automatically default to cash»); для платника-одержувача
    // готівка й очікується.
    const np = values.novaPost;
    if (np.payerType !== "Recipient" && np.payerContractNumber.trim() === "") {
      c.add("carrier", "payer", "todo", { reason: np.payerType === "Sender" ? "sender" : "third" }, "settings?tab=carriers");
    } else {
      const otherPayer = review?.settings.find((r) => r.otherPayer)?.otherPayer ?? 0;
      const params = { payer: np.payerType, otherPayer, considered: review?.shipments.considered ?? 0 };
      c.add("carrier", "payer", "ok", params, "settings?tab=carriers", otherPayer > 0 ? ["otherPayer"] : []);
    }

    const [source, cabinet] = await Promise.all([loadTrackingSource(ctx), loadCabinetState(ctx)]);
    const answer = source?.last && source.last.requested > 0 ? source.last : null;
    const documentsOnly = source !== null && source.working.length > 0 && source.working.every((w) => !w.movement);
    if (!values.tracking.enabled) c.add("carrier", "tracking", "todo", {}, "settings?tab=carriers");
    else if (!answer) c.add("carrier", "tracking", "api", { reason: "never" }, "settings?tab=carriers");
    else if (answer.found === 0) {
      c.add("carrier", "tracking", "api", { reason: "not_found", at: answer.at, requested: answer.requested }, "settings?tab=carriers");
    } else {
      const params = { at: answer.at, found: answer.found, requested: answer.requested, minutes: values.tracking.intervalMinutes };
      c.add("carrier", "tracking", documentsOnly ? "info" : "ok", params, "settings?tab=carriers");
    }

    if (!isProduction) c.add("carrier", "duplicates", "na");
    else if (cabinet && Date.parse(cabinet.readAt) >= now.getTime() - CABINET_FRESH_HOURS * HOUR_MS) {
      // Кабінет прочитано, але більшість накладних не зіставлено із замовленнями — «захищено» було б неправдою.
      const o = review?.orders;
      const waybills = o ? o.waybills - (o.older ?? 0) : 0;
      if (o && waybills > 0 && o.matched < waybills * REVIEW_OK_SHARE) {
        c.add("carrier", "duplicates", "api", { reason: "unmatched", at: cabinet.readAt, matched: o.matched, waybills }, "settings?tab=carriers");
      } else c.add("carrier", "duplicates", "ok", { at: cabinet.readAt }, "settings?tab=carriers");
    } else c.add("carrier", "duplicates", "api", cabinet ? { reason: "stale", at: cabinet.readAt } : { reason: "never" }, "settings?tab=carriers");
  }
  if (!isProduction) c.add("carrier", "shipments", "na");
  else if (novaPost?.capabilities.createShipment) c.add("carrier", "shipments", "ok");
  else c.add("carrier", "shipments", "later");

  // ---------------------------------------------------------------- митниця
  const customs = values.customs;
  // Країни, куди справді можна оформити посилку: спершу з замовлень (найчастіші), далі — дозволені правилами країн.
  const home = shipper.countryCode.trim().toUpperCase();
  const enabledRules = [...rules].flatMap(([code, enabled]) => (enabled ? [code] : [])).sort();
  const abroad = [...new Set([...orderCountries.map((r) => r.code), ...enabledRules])].filter((code) => code !== home && rules.get(code) !== false);
  const payers = customsPayers(abroad, customs.incoterm, await loadCustomsFees(db));
  const terms = customs.incoterm === "DAP" ? "dap" : payers.sender.length + payers.recipient.length === 0 ? "pending" : "ddp";
  c.add(
    "customs",
    "terms",
    "info",
    {
      reason: terms,
      exportReason: customs.exportReason,
      invoiceType: customs.invoiceType,
      senderCount: payers.sender.length,
      sender: listed(payers.sender, CUSTOMS_COUNTRIES_SHOWN),
      recipientCount: payers.recipient.length,
      recipient: listed(payers.recipient, CUSTOMS_COUNTRIES_SHOWN),
      unknownCount: payers.unknown.length,
      unknown: listed(payers.unknown, CUSTOMS_COUNTRIES_SHOWN),
    },
    "settings?tab=sender",
    [
      ...(terms === "ddp" ? (["sender", "recipient", "unknown"] as const).filter((k) => payers[k].length > 0) : []),
      ...(terms === "ddp" && payers.limited ? (["limit"] as const) : []),
      "invoice",
    ],
  );

  // Дві заяви для митниці від імені власника: відповідь — лише його дотиком (confirmations.server.ts), ризик — поруч.
  const days = READINESS_ORDERS_WINDOW_DAYS;
  const euOrders = ordersTo(EU_COUNTRY_CODES);
  if (customs.manufacturerConfirmed) c.add("customs", "manufacturer", "ok", {}, "settings?tab=sender");
  else if (euOrders > 0) c.add("customs", "manufacturer", "todo", { count: euOrders, days }, "settings?tab=sender", ["risk"]);
  else c.add("customs", "manufacturer", "info", { days }, "settings?tab=sender");
  const registrationOrders = ordersTo(REGISTRATION_ADDRESS_COUNTRIES);
  const countries = [...REGISTRATION_ADDRESS_COUNTRIES].join(",");
  if (customs.recipientRegistrationAddress === "shipping" && customs.recipientRegistrationAddressConfirmed) {
    c.add("customs", "registrationAddress", "ok", {}, "settings?tab=sender");
  } else if (registrationOrders > 0) {
    c.add("customs", "registrationAddress", "todo", { count: registrationOrders, days, countries }, "settings?tab=sender", ["risk"]);
  } else c.add("customs", "registrationAddress", "info", { days, countries }, "settings?tab=sender");

  // HS-коди WHEELIE BAR за країною: до звірки з митним брокером накладні автоматично не створюються (hs-rule.server.ts).

  // Без правила країни замовлення не проходить перевірку (COUNTRY_UNSUPPORTED) — правило додає людина. Вимкнена доставка
  // (COUNTRY_SHIPPING_DISABLED) — чиєсь свідоме рішення, а не недороблена справа.
  const withoutRule = orderCountries.filter((r) => !rules.has(r.code)).map((r) => r.code);
  const disabled = orderCountries.filter((r) => rules.get(r.code) === false).map((r) => r.code);
  const countryParams = {
    days,
    count: orderCountries.length,
    // Коди з кількістю («DE:4,PL:3»); назви країн мовою інтерфейсу підставляє сторінка (countryName).
    countries: listed(orderCountries.map((r) => `${r.code}:${r.n}`), READINESS_MAX_COUNTRIES),
    blocked: withoutRule.join(","),
    disabled: disabled.join(","),
  };
  if (withoutRule.length > 0) c.add("customs", "countries", "todo", countryParams, "country-rules", disabled.length > 0 ? ["disabled"] : []);
  else if (disabled.length > 0) c.add("customs", "countries", "info", { ...countryParams, reason: "disabled" }, "country-rules");
  else if (orderCountries.length === 0) c.add("customs", "countries", "info", { days, reason: "none" }, "country-rules");
  else c.add("customs", "countries", "ok", countryParams, "country-rules");

  // ---------------------------------------------------------------- товари (активні в Shopify, без вилучених варіантів)
  // Статус без значення (демо-каталог, записи до синхронізації статусу) вважається активним; чернетки й архівні товари
  // Shopify не продаються — не рахуються. Діє перевизначення застосунку, інакше — Shopify (як effectiveVariant; збіг із
  // переліком «Без митних даних» на сторінці «Товари» перевіряє тест). Ключі — константи коду.
  const liveVariant = and(sql`coalesce(${products.status}, 'ACTIVE') = 'ACTIVE'`, isNull(productVariants.removedAt));
  const override = (key: string) => sql`${productVariants.customsOverrides} ->> ${sql.raw(`'${key}'`)}`;
  const lacksText = (key: "hsCode" | "countryOfOrigin" | "customsDescription" | "material") =>
    sql`((${override(key)}) is null and coalesce(btrim(${productVariants[key]}), '') = '')`;
  const hsByRule = await hsRuleVariantIds(db, customs.wheelieBarHs);
  const lacksHs = hsByRule.length > 0 ? sql`(${lacksText("hsCode")} and ${notInArray(productVariants.id, hsByRule)})` : lacksText("hsCode");
  const lacksNumber = (key: "weightGrams" | "lengthMm" | "widthMm" | "heightMm") => sql`((${override(key)}) is null and ${productVariants[key]} is null)`;
  const lacks = {
    hsCode: lacksHs,
    countryOfOrigin: lacksText("countryOfOrigin"),
    customsDescription: lacksText("customsDescription"),
    material: lacksText("material"),
    weightGrams: lacksNumber("weightGrams"),
  };
  const hsDigits = sql`length(regexp_replace(coalesce(${override("hsCode")}, ${productVariants.hsCode}, ''), '[^0-9]', '', 'g'))`;
  const counted = (condition: SQL) => sql<number>`count(*) filter (where ${condition})`.mapWith(Number);
  const [stats] = await db
    .select({
      total: count(),
      required: counted(sql`${lacks.hsCode} or ${lacks.countryOfOrigin} or ${lacks.customsDescription} or ${lacks.material}`),
      hsCode: counted(lacks.hsCode),
      countryOfOrigin: counted(lacks.countryOfOrigin),
      customsDescription: counted(lacks.customsDescription),
      material: counted(lacks.material),
      weightGrams: counted(lacks.weightGrams),
      withHs: counted(sql`${hsDigits} > 0`),
      wrongHs: counted(sql`${hsDigits} > 0 and ${hsDigits} not between ${NOVA_POST_MIN_HS_DIGITS} and ${NOVA_POST_MAX_HS_DIGITS}`),
      notTenHs: counted(sql`${hsDigits} between ${NOVA_POST_MIN_HS_DIGITS} and ${NOVA_POST_MAX_HS_DIGITS - 1}`),
      noDimensions: counted(sql`${lacksNumber("lengthMm")} or ${lacksNumber("widthMm")} or ${lacksNumber("heightMm")}`),
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(liveVariant);
  const total = num(stats?.total);
  if (total === 0) {
    // Активних товарів ще немає (демо без каталогу або синхронізація не завершена) — один рядок замість трьох.
    c.add("products", "customs", "info", { reason: "none", total: 0 }, "products");
  } else {
    // Матеріал сталевих WHEELIE BAR, до яких правило «Steel» ще не дійшло, — не питання власнику: застосунок запише його сам,
    // і блоки відповідей нижче про нього не питають (та сама умова, що lacksAnswer у products/product-answers.ts).
    const auto =
      num(stats?.material) > 0
        ? (await classifyCatalog(db)).filter((v) => v.live && !v.hasMaterial && v.verdict.kind === "steel" && !v.filledBefore)
        : [];
    const onlyMaterial = auto.filter(({ effective: e }) => [e.hsCode, e.countryOfOrigin, e.customsDescription].every((x) => (x ?? "").trim() !== ""));
    const required = num(stats?.required) - onlyMaterial.length;
    const missingOf = { ...stats, material: num(stats?.material) - auto.length };
    const noWeight = num(stats?.weightGrams);
    const autoNote = auto.length > 0 ? (["auto"] as const) : [];
    // Чого саме бракує й скільком варіантам («hsCode:5,material:2»); назви полів підставляє сторінка.
    const lacking = PRODUCT_FIELDS.flatMap((f) => (num(missingOf[f]) > 0 ? [`${f}:${num(missingOf[f])}`] : [])).join(",");
    if (required > 0) c.add("products", "customs", "todo", { count: required, total, lacking, auto: auto.length }, "products?missing=1", [...(noWeight > 0 ? (["weight"] as const) : []), ...autoNote]);
    else if (noWeight > 0) c.add("products", "customs", "optional", { count: noWeight, total, auto: auto.length }, "products?missing=1", [...autoNote]);
    else if (auto.length > 0) c.add("products", "customs", "info", { reason: "auto", total, auto: auto.length }, "products?missing=1");
    else c.add("products", "customs", "ok", { total }, "products?missing=1");

    // Рядок про довжину — лише коли є що перевіряти: про відсутні HS-коди вже питає «Дані товарів для митниці».
    const withHs = num(stats?.withHs);
    const wrongHs = num(stats?.wrongHs);
    const tenDigitOrders = ordersTo(HS_TEN_DIGIT_COUNTRIES);
    const notTenHs = tenDigitOrders > 0 ? num(stats?.notTenHs) : 0;
    const ten = {
      ten: notTenHs,
      orders: tenDigitOrders,
      days,
      countries: orderCountries.filter((r) => HS_TEN_DIGIT_COUNTRIES.has(r.code)).map((r) => r.code).join(","),
    };
    if (wrongHs > 0) c.add("products", "hsLength", "todo", { ...ten, count: wrongHs, reason: "length" }, "products", notTenHs > 0 ? ["ten"] : []);
    else if (notTenHs > 0) c.add("products", "hsLength", "todo", { ...ten, reason: "ten" }, "products");
    else if (withHs > 0) c.add("products", "hsLength", "ok", { withHs, total }, "products");

    const noDimensions = num(stats?.noDimensions);
    c.add("products", "dimensions", noDimensions > 0 ? "optional" : "ok", { count: noDimensions, total }, "settings?tab=dimensions");
  }

  // ---------------------------------------------------------------- коробки
  const [boxes] = await db
    .select({
      total: count(),
      complete: counted(
        sql`${packagingMaterials.innerLengthMm} is not null and ${packagingMaterials.innerWidthMm} is not null and ${packagingMaterials.innerHeightMm} is not null`,
      ),
    })
    .from(packagingMaterials)
    .where(and(eq(packagingMaterials.active, true), inArray(packagingMaterials.kind, [...BOX_KINDS])));
  const box = { total: num(boxes?.total), complete: num(boxes?.complete) };
  if (box.complete === 0) c.add("packaging", "boxes", "todo", box, "warehouse/materials");
  else if (!values.warehouse.boxRules.bar) c.add("packaging", "boxes", "optional", { ...box, reason: "rule" }, "settings?tab=packaging");
  else if (Object.values(MYSTERY_RULE_KEY).some((k) => !values.warehouse.boxRules[k]) && (await sellsMysteryBox(db))) c.add("packaging", "boxes", "optional", { ...box, reason: "mystery" }, "settings?tab=packaging");
  else if (box.complete < box.total) c.add("packaging", "boxes", "optional", { ...box, reason: "size" }, "warehouse/materials");
  else c.add("packaging", "boxes", "ok", box, "warehouse/materials");

  // ---------------------------------------------------------------- склад (накладним не заважає)
  const opening = await getInventoryOpeningStatus(db);
  if (!opening.initializedAt) c.add("warehouse", "inventory", "optional", { reason: "closed", count: opening.trackedVariants }, "warehouse");
  else if (opening.unopenedTracked > 0) {
    c.add("warehouse", "inventory", "optional", { reason: "partial", count: opening.unopenedTracked, opened: opening.openedVariants }, "warehouse");
  } else c.add("warehouse", "inventory", "ok", { opened: opening.openedVariants }, "warehouse");

  // ---------------------------------------------------------------- Telegram
  const telegram = await telegramStatus(ctx);
  if (!values.telegram.enabled) c.add("telegram", "bot", "todo", { reason: "disabled" }, "telegram");
  else if (telegram.tokenConfigured && telegram.connected) c.add("telegram", "bot", "ok", { bot: telegram.botUsername ? `@${telegram.botUsername}` : "—" }, "telegram");
  else if (!isProduction && !telegram.tokenConfigured) c.add("telegram", "bot", "na", {}, "telegram/simulator");
  else c.add("telegram", "bot", "todo", { reason: telegram.tokenConfigured ? "not_connected" : "no_token" }, "telegram");
  const linkRows = await db
    .select({ role: messengerLinks.actorRole, n: count() })
    .from(messengerLinks)
    .where(and(eq(messengerLinks.channel, "telegram"), eq(messengerLinks.status, "active")))
    .groupBy(messengerLinks.actorRole);
  const linked = (role: string) => num(linkRows.find((r) => r.role === role)?.n);
  c.add("telegram", "owner", linked("owner") > 0 ? "ok" : "todo", {}, "telegram");
  const [staff] = await db
    .select({ n: count() })
    .from(staffMembers)
    .where(and(eq(staffMembers.active, true), eq(staffMembers.role, "staff")));
  const staffLinked = linked("staff");
  if (staffLinked > 0) c.add("telegram", "staff", "ok", { count: staffLinked }, "telegram");
  else if (num(staff?.n) > 0) c.add("telegram", "staff", "optional", { staff: num(staff?.n) }, "telegram");
  else c.add("telegram", "staff", "info", {}, "staff");

  // ---------------------------------------------------------------- робота й безпека
  c.add("operations", "automation", "info", { mode: values.automation.mode }, "settings?tab=automation", values.automation.globalPause ? ["paused"] : []);
  const m = values.monitoring;
  if (m.enabled) {
    c.add(
      "operations",
      "monitoring",
      "ok",
      { noWaybill: m.noWaybillHours, notHandedOver: m.notHandedOverHours, customs: m.customsDays, stale: m.staleDays },
      "settings?tab=notifications",
    );
  } else c.add("operations", "monitoring", "optional", {}, "settings?tab=notifications"); // накладним не заважає: вимкнув власник
  // Копія бази — завжди «за бажанням»: власник просив не нагадувати про неї без технічної потреби.
  const backup = await loadBackupStatus(db, { now });
  if (backup.stale) {
    c.add("operations", "backup", "optional", { reason: backup.lastDownloadAt ? "stale" : "never", at: backup.lastDownloadAt ?? "" }, "settings?tab=backup");
  } else c.add("operations", "backup", "ok", { at: backup.lastDownloadAt ?? "" }, "settings?tab=backup");

  const evidence = review && {
    producers: review.products.producers.slice(0, EVIDENCE_PRODUCERS),
    lines: review.products.lines,
    registrationCountries: review.countries.filter((r) => REGISTRATION_ADDRESS_COUNTRIES.has(r.value)),
  };
  return { items: c.items, counts: countReadiness(c.items), evidence, checkedAt: now.toISOString() };
}
