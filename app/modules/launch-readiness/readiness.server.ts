/**
 * «Налаштування → Готовність до запуску» (лише власник): ЄДИНИЙ перелік того, що ще потрібно заповнити чи перевірити
 * перед першою реальною накладною й щоденною роботою. Лише читання: жодних змін у базі, Shopify, Nova Post чи Telegram
 * (перевірку підключення Nova Post власник запускає окремою кнопкою — тут лише її останній результат із журналу).
 *
 * Правила ті самі, що блокують накладну (без дублювання логіки): обов'язкові поля відправника —
 * missingRequiredShipperFields, митні дані товару — missingCustomsCondition (сторінка «Товари»), HS-код Nova Post —
 * 8–10 цифр (mapping.ts), номер виробника для ЄС — customs.manufacturerConfirmed (real-data.ts), адреса реєстрації —
 * REGISTRATION_ADDRESS_COUNTRIES, коробки — внутрішні габарити й вага тари (без них — шаблонна упаковка, real-data.ts).
 *
 * Без персональних даних і секретів: лише кількості, стани, назви полів, домен магазину й номер відділення відправника
 * (не номер договору, не ключі, не значення змінних середовища).
 */
import { and, count, desc, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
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
import {
  EU_COUNTRY_CODES,
  NOVA_POST_CODE,
  NOVA_POST_DIVISION_NUMBER_PATTERN,
  REGISTRATION_ADDRESS_COUNTRIES,
} from "~/integrations/carriers/nova-post/mapping";
import { loadBackupStatus } from "~/modules/backup/status.server";
import { getInventoryOpeningStatus } from "~/modules/inventory/opening.server";
import { BOX_KINDS } from "~/modules/packaging/box-selection";
import { missingCustomsCondition } from "~/modules/products/repository.server";
import { hasScope } from "~/modules/rates/carrier-service.server";
import { missingRequiredShipperFields } from "~/modules/settings/schema";
import { loadSettings } from "~/modules/settings/settings.server";
import { boundShop, storeNeedsSwitch } from "~/modules/shopify-sync/store-binding.server";
import { webhookConfigKey, webhookSubscriptionStatus } from "~/modules/shopify-sync/webhook-subscriptions.server";
import { telegramStatus } from "~/modules/telegram/setup.server";
import type { RequestContext } from "~/server/types";

/**
 * Стан пункту:
 * - ok — готово;
 * - todo — потрібні ваші дані чи дія (лічильник вкладки й головної);
 * - api — можна зробити лише тоді, коли запрацює API Nova Post (довідник відділень, перевірка підключення);
 * - later — останній крок запуску, лише після перевірки й вашого окремого дозволу (реальне створення накладних);
 * - info — довідка або необов'язково зараз (дія не потрібна);
 * - na — не стосується цього режиму (демо без Shopify і Nova Post).
 */
export const READINESS_STATES = ["todo", "api", "later", "ok", "info", "na"] as const;
export type ReadinessState = (typeof READINESS_STATES)[number];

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
    division: ["ok", "api", "na"],
  },
  carrier: {
    apiKey: ["ok", "todo", "na"],
    connection: ["ok", "api", "na"],
    payer: ["ok", "todo", "na"],
    tracking: ["ok", "todo"],
    shipments: ["ok", "later", "na"],
  },
  customs: {
    terms: ["info"],
    manufacturer: ["ok", "todo", "info"],
    registrationAddress: ["ok", "todo", "info"],
    countries: ["ok", "todo", "info"],
  },
  products: {
    customs: ["ok", "todo", "info"],
    hsLength: ["ok", "todo", "info"],
    dimensions: ["ok", "info"],
  },
  packaging: {
    boxes: ["ok", "todo"],
  },
  warehouse: {
    inventory: ["ok", "todo"],
  },
  telegram: {
    bot: ["ok", "todo", "na"],
    owner: ["ok", "todo"],
    staff: ["ok", "todo", "info"],
  },
  operations: {
    automation: ["info"],
    monitoring: ["ok", "todo"],
    backup: ["ok", "todo"],
  },
} as const satisfies Record<string, Record<string, readonly ReadinessState[]>>;

/**
 * Пункти, текст стану яких залежить від причини (`params.reason`): ключ `readiness.<group>.<item>.<state>.<reason>`.
 */
export const READINESS_REASONS = {
  "telegram.bot.todo": ["disabled", "no_token", "not_connected"],
  "operations.backup.todo": ["never", "stale"],
} as const satisfies Record<string, readonly string[]>;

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
  /** Шлях у застосунку відносно basePath (`settings?tab=sender`, `products?missing=1`) або null. */
  href: string | null;
}

export interface LaunchReadiness {
  items: ReadinessItem[];
  counts: Record<ReadinessState, number>;
  checkedAt: string;
}

/** Вікно «нещодавніх» замовлень для країн (ЄС, адреса реєстрації). */
export const READINESS_ORDERS_WINDOW_DAYS = 90;
/** Дані покупців: перевіряються замовлення за останні N днів; висновок «не передаються» — лише з MIN замовлень. */
export const CUSTOMER_DATA_WINDOW_DAYS = 30;
export const CUSTOMER_DATA_MIN_ORDERS = 3;
/** Скільки країн замовлень показати в переліку (решта — «…»). */
export const READINESS_MAX_COUNTRIES = 15;
/** Невдалі (dead) завдання синхронізації Shopify за останні N днів. */
export const SYNC_FAILURE_WINDOW_DAYS = 7;
/** HS-код для Nova Post — щонайменше 8 цифр (mapping.ts: 8–10; MD/CA — рівно 10). */
export const NOVA_POST_MIN_HS_DIGITS = 8;

/** Дозволи Shopify, без яких робочий процес неповний (читання замовлень і товарів, трек-номер у Shopify). */
const REQUIRED_SCOPES: ReadonlyArray<{ scope: string; alternatives: readonly string[] }> = [
  { scope: "read_orders", alternatives: ["read_orders", "write_orders"] },
  { scope: "read_all_orders", alternatives: ["read_all_orders"] },
  { scope: "read_products", alternatives: ["read_products", "write_products"] },
  { scope: "read_inventory", alternatives: ["read_inventory", "write_inventory"] },
  { scope: "write_merchant_managed_fulfillment_orders", alternatives: ["write_merchant_managed_fulfillment_orders"] },
];
const FULFILLMENT_SCOPE = "write_merchant_managed_fulfillment_orders";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Лічильники станів (головна й лічильник вкладки — лише todo). */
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
  ): void {
    this.items.push({ group, item, state: state as ReadinessState, params, href });
  }
}

const iso = (d: Date | null | undefined): string => (d ? d.toISOString() : "");
const num = (v: unknown): number => Number(v ?? 0) || 0;

/** Замовлення за останні N днів до вказаних країн (без тестових замовлень Shopify). */
async function recentOrdersTo(db: DbOrTx, countries: ReadonlySet<string>, since: Date): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(orders)
    .where(and(gte(orders.placedAt, since), eq(orders.shopifyTest, false), inArray(orders.shipCountryCode, [...countries])));
  return num(row?.n);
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

/** Повний перелік (лише читання). Дозвіл перевіряє сторінка: власник (роль owner). */
export async function loadLaunchReadiness(ctx: RequestContext): Promise<LaunchReadiness> {
  const db = ctx.db;
  const now = ctx.now();
  const { values } = await loadSettings(db);
  const c = new Collector();
  const isProduction = ctx.mode === "production";
  const novaPost = ctx.carriers.get(NOVA_POST_CODE);
  // Nova Post у робочому режимі — завжди (навіть без ключа); у демо — лише якщо перевізника зареєстровано.
  const novaPostRelevant = isProduction || novaPost !== undefined;

  // ---------------------------------------------------------------- Shopify
  await checkShopify(ctx, c, values.tracking.pushToShopify);

  // ---------------------------------------------------------------- відправник
  const missing = missingRequiredShipperFields(values.shipper);
  if (missing.length > 0) c.add("sender", "fields", "todo", { count: missing.length, fields: missing.join(",") }, "settings?tab=sender");
  else c.add("sender", "fields", "ok", {}, "settings?tab=sender");
  const shipper = values.shipper;
  if (!novaPostRelevant) c.add("sender", "division", "na");
  else if (shipper.senderDivision) c.add("sender", "division", "ok", { number: shipper.senderDivision.number }, "settings?tab=sender");
  else if (NOVA_POST_DIVISION_NUMBER_PATTERN.test(shipper.carrierBranch.trim())) {
    c.add("sender", "division", "ok", { number: shipper.carrierBranch.trim() }, "settings?tab=sender");
  } else c.add("sender", "division", "api", {}, "settings?tab=sender");

  // ---------------------------------------------------------------- Nova Post
  if (!novaPostRelevant) {
    c.add("carrier", "apiKey", "na");
    c.add("carrier", "connection", "na");
    c.add("carrier", "payer", "na");
  } else {
    c.add("carrier", "apiKey", novaPost ? "ok" : "todo", {}, "settings?tab=carriers");
    const [check] = await db
      .select({ at: auditLog.createdAt, details: auditLog.details })
      .from(auditLog)
      .where(eq(auditLog.action, "nova_post.connection_check"))
      .orderBy(desc(auditLog.createdAt))
      .limit(1);
    if (check && (check.details as { authorized?: unknown }).authorized === true) {
      c.add("carrier", "connection", "ok", { at: iso(check.at) }, "settings?tab=carriers");
    } else c.add("carrier", "connection", "api", { at: iso(check?.at) }, "settings?tab=carriers");
    const np = values.novaPost;
    if (np.payerType === "ThirdPerson" && np.payerContractNumber.trim() === "") c.add("carrier", "payer", "todo", { payer: np.payerType }, "settings?tab=carriers");
    else c.add("carrier", "payer", "ok", { payer: np.payerType }, "settings?tab=carriers");
  }
  if (values.tracking.enabled) c.add("carrier", "tracking", "ok", { minutes: values.tracking.intervalMinutes }, "settings?tab=carriers");
  else c.add("carrier", "tracking", "todo", {}, "settings?tab=carriers");
  if (!isProduction) c.add("carrier", "shipments", "na");
  else if (novaPost?.capabilities.createShipment) c.add("carrier", "shipments", "ok");
  else c.add("carrier", "shipments", "later");

  // ---------------------------------------------------------------- митниця
  const customs = values.customs;
  c.add("customs", "terms", "info", { incoterm: customs.incoterm, exportReason: customs.exportReason, invoiceType: customs.invoiceType }, "settings?tab=sender");
  const since = new Date(now.getTime() - READINESS_ORDERS_WINDOW_DAYS * DAY_MS);
  if (customs.manufacturerConfirmed) c.add("customs", "manufacturer", "ok", {}, "settings?tab=sender");
  else {
    const euOrders = await recentOrdersTo(db, EU_COUNTRY_CODES, since);
    c.add("customs", "manufacturer", euOrders > 0 ? "todo" : "info", { count: euOrders, days: READINESS_ORDERS_WINDOW_DAYS }, "settings?tab=sender");
  }
  // Перелік країн — у заголовку пункту для будь-якого стану («Адреса реєстрації (DE, SK, HU, FR)»).
  const registrationCountries = [...REGISTRATION_ADDRESS_COUNTRIES].join(", ");
  if (customs.recipientRegistrationAddress === "shipping" && customs.recipientRegistrationAddressConfirmed) {
    c.add("customs", "registrationAddress", "ok", { countries: registrationCountries }, "settings?tab=sender");
  } else {
    const regOrders = await recentOrdersTo(db, REGISTRATION_ADDRESS_COUNTRIES, since);
    c.add(
      "customs",
      "registrationAddress",
      regOrders > 0 ? "todo" : "info",
      { count: regOrders, days: READINESS_ORDERS_WINDOW_DAYS, countries: registrationCountries },
      "settings?tab=sender",
    );
  }

  // Країни замовлень: без правила країни (COUNTRY_UNSUPPORTED) або з вимкненою доставкою (COUNTRY_SHIPPING_DISABLED)
  // замовлення не проходять перевірку — власник додає країну на сторінці «Правила країн».
  const byCountry = await db
    .select({ code: orders.shipCountryCode, n: count() })
    .from(orders)
    .where(and(gte(orders.placedAt, since), eq(orders.shopifyTest, false), isNotNull(orders.shipCountryCode)))
    .groupBy(orders.shipCountryCode)
    .orderBy(desc(count()), orders.shipCountryCode);
  if (byCountry.length === 0) c.add("customs", "countries", "info", { days: READINESS_ORDERS_WINDOW_DAYS }, "country-rules");
  else {
    const rules = new Map(
      (await db.select({ code: countryRules.countryCode, enabled: countryRules.shippingEnabled }).from(countryRules)).map((r) => [
        r.code.trim().toUpperCase(),
        r.enabled,
      ]),
    );
    // Код країни нормалізується (у старих записах трапляється нижній регістр) — одна країна = один рядок.
    const merged = new Map<string, number>();
    for (const r of byCountry) {
      const code = (r.code ?? "").trim().toUpperCase();
      if (code) merged.set(code, (merged.get(code) ?? 0) + num(r.n));
    }
    const codes = [...merged.entries()].map(([code, n]) => ({ code, n })).sort((a, b) => b.n - a.n || a.code.localeCompare(b.code));
    const blocked = codes.filter((r) => rules.get(r.code) !== true).map((r) => r.code);
    // Коди з кількістю («DE:4,PL:3»); назви країн мовою інтерфейсу підставляє сторінка (countryName).
    const shown = codes.slice(0, READINESS_MAX_COUNTRIES).map((r) => `${r.code}:${r.n}`);
    const countries = codes.length > READINESS_MAX_COUNTRIES ? `${shown.join(",")},…` : shown.join(",");
    c.add(
      "customs",
      "countries",
      blocked.length > 0 ? "todo" : "ok",
      { days: READINESS_ORDERS_WINDOW_DAYS, count: codes.length, countries, blocked: blocked.join(",") },
      "country-rules",
    );
  }

  // ---------------------------------------------------------------- товари (активні в Shopify, без вилучених варіантів)
  // Статус без значення (демо-каталог, записи до синхронізації статусу) вважається активним; чернетки й архівні товари
  // Shopify не продаються — не рахуються.
  const liveVariant = and(sql`coalesce(${products.status}, 'ACTIVE') = 'ACTIVE'`, isNull(productVariants.removedAt));
  const hsDigits = sql`length(regexp_replace(coalesce(${productVariants.customsOverrides} ->> 'hsCode', ${productVariants.hsCode}, ''), '[^0-9]', '', 'g'))`;
  const [variantStats] = await db
    .select({
      total: count(),
      missingCustoms: sql<number>`count(*) filter (where ${missingCustomsCondition()})`.mapWith(Number),
      shortHs: sql<number>`count(*) filter (where ${hsDigits} between 1 and ${NOVA_POST_MIN_HS_DIGITS - 1})`.mapWith(Number),
      withHs: sql<number>`count(*) filter (where ${hsDigits} > 0)`.mapWith(Number),
      noDimensions: sql<number>`count(*) filter (where ${productVariants.lengthMm} is null or ${productVariants.widthMm} is null or ${productVariants.heightMm} is null)`.mapWith(Number),
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(liveVariant);
  const totalVariants = num(variantStats?.total);
  const missingCustoms = num(variantStats?.missingCustoms);
  const shortHs = num(variantStats?.shortHs);
  const withHs = num(variantStats?.withHs);
  const noDimensions = num(variantStats?.noDimensions);
  if (totalVariants === 0) {
    // Активних товарів ще немає (демо без каталогу або синхронізація не завершена) — один рядок замість трьох.
    c.add("products", "customs", "info", { total: 0 }, "products");
  } else {
    c.add("products", "customs", missingCustoms > 0 ? "todo" : "ok", { count: missingCustoms, total: totalVariants }, "products?missing=1");
    // Без жодного HS-коду «Готово» було б порожньою правдою: «info» — коди ще не заповнені (їх рахує пункт «Митні дані»).
    c.add(
      "products",
      "hsLength",
      shortHs > 0 ? "todo" : withHs === 0 ? "info" : "ok",
      { count: shortHs, withHs, total: totalVariants, digits: NOVA_POST_MIN_HS_DIGITS },
      "products",
    );
    c.add("products", "dimensions", noDimensions > 0 ? "info" : "ok", { count: noDimensions, total: totalVariants }, "settings?tab=dimensions");
  }

  // ---------------------------------------------------------------- коробки
  const [boxes] = await db
    .select({
      total: count(),
      complete: sql<number>`count(*) filter (where ${packagingMaterials.innerLengthMm} is not null and ${packagingMaterials.innerWidthMm} is not null and ${packagingMaterials.innerHeightMm} is not null and ${packagingMaterials.tareWeightGrams} is not null)`.mapWith(Number),
    })
    .from(packagingMaterials)
    .where(and(eq(packagingMaterials.active, true), inArray(packagingMaterials.kind, [...BOX_KINDS])));
  const boxTotal = num(boxes?.total);
  const boxComplete = num(boxes?.complete);
  if (boxTotal === 0 || boxComplete < boxTotal) {
    c.add("packaging", "boxes", "todo", { total: boxTotal, complete: boxComplete, incomplete: boxTotal - boxComplete }, "warehouse/materials");
  } else c.add("packaging", "boxes", "ok", { total: boxTotal }, "warehouse/materials");

  // ---------------------------------------------------------------- склад
  const opening = await getInventoryOpeningStatus(db);
  if (!opening.initializedAt) c.add("warehouse", "inventory", "todo", { count: opening.trackedVariants, opened: 0 }, "warehouse");
  else if (opening.unopenedTracked > 0) c.add("warehouse", "inventory", "todo", { count: opening.unopenedTracked, opened: opening.openedVariants }, "warehouse");
  else c.add("warehouse", "inventory", "ok", { opened: opening.openedVariants, at: iso(opening.initializedAt) }, "warehouse");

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
  else if (num(staff?.n) > 0) c.add("telegram", "staff", "todo", { staff: num(staff?.n) }, "telegram");
  else c.add("telegram", "staff", "info", {}, "staff");

  // ---------------------------------------------------------------- робота й безпека
  c.add("operations", "automation", "info", { mode: values.automation.mode, paused: values.automation.globalPause ? 1 : 0 }, "settings?tab=automation");
  const m = values.monitoring;
  if (m.enabled) {
    c.add(
      "operations",
      "monitoring",
      "ok",
      { noWaybill: m.noWaybillHours, notHandedOver: m.notHandedOverHours, customs: m.customsDays, stale: m.staleDays },
      "settings?tab=notifications",
    );
  } else c.add("operations", "monitoring", "todo", {}, "settings?tab=notifications");
  const backup = await loadBackupStatus(db, { now });
  if (backup.stale) {
    c.add(
      "operations",
      "backup",
      "todo",
      { reason: backup.lastDownloadAt ? "stale" : "never", at: backup.lastDownloadAt ?? "", days: backup.remindAfterDays },
      "settings?tab=backup",
    );
  } else c.add("operations", "backup", "ok", { at: backup.lastDownloadAt ?? "" }, "settings?tab=backup");

  return { items: c.items, counts: countReadiness(c.items), checkedAt: now.toISOString() };
}
