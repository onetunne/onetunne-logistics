/**
 * Перевірка сервера «пакування» (/ops/check, лише читання): товари (вага, SKU, колекції), коробки, шаблони комплектації й те,
 * у чому товари справді їхали за прийнятими накладними кабінету Nova Post (GET /shipments). Без персональних даних, номерів
 * накладних і текстів клієнта: лише розміри, вага, платник, дати й товари.
 */
import { and, asc, desc, eq, gte, inArray, isNotNull } from "drizzle-orm";
import { collections, kitTemplateCollections, kitTemplateLines, kitTemplateProducts, kitTemplates, orderLineItems, orders, packagingMaterials, productCollections, productVariants, products } from "~/db/schema";
import { ORDER_EXTRA_FIELDS_LIMIT, ORDER_EXTRA_FIELDS_QUERY, type OrderExtraFields, PRODUCT_TEXTS_PAGE_SIZE, PRODUCT_TEXTS_QUERY, type GqlPage } from "~/integrations/shopify/product-fields-graphql";
import { isInternationalFromUkraine, recipientFieldNames, registrationAddressUse, type ListedShipment } from "~/integrations/carriers/nova-post/shipment-list";
import { cabinetClient, readPage } from "~/modules/carrier-review/cabinet.server";
import { loadMatchContext } from "~/modules/carrier-review/waybill-match.server";
import { matchWaybillsToOrders, waybillRef } from "~/modules/carrier-review/waybill-order-match";
import { loadLineItemsByOrder } from "~/modules/bulk-operations/candidates.server";
import { listBoxMemory } from "~/modules/packaging/box-memory.server";
import { parcelGoods, parcelGoodsWeightGrams } from "~/modules/packaging/parcel";
import { effectiveVariant } from "~/modules/products/customs-overrides";
import { getSetting } from "~/modules/settings/settings.server";
import { loadShopifyProductFields, readCustomsFieldValues } from "~/modules/shopify-sync/product-fields.server";
import { adminClientFor } from "~/integrations/shopify/admin-client.server";
import { boundShop } from "~/modules/shopify-sync/store-binding.server";
import type { RequestContext } from "~/server/types";

const DAY_MS = 86_400_000;

/** Каталог, коробки, шаблони й склад замовлень за період. */
export async function packagingCatalog(ctx: RequestContext, input: { days: number }) {
  const since = new Date(ctx.now().getTime() - input.days * DAY_MS);
  const fields = await loadShopifyProductFields(ctx.db);
  const [goods, variants, inCollections, boxes, templates, lines, byProduct, byCollection, sold] = [
    await ctx.db.select().from(products).orderBy(asc(products.title)),
    await ctx.db.select().from(productVariants),
    await ctx.db.select({ productId: productCollections.productId, title: collections.title }).from(productCollections).innerJoin(collections, eq(collections.id, productCollections.collectionId)),
    await ctx.db.select().from(packagingMaterials),
    await ctx.db.select().from(kitTemplates),
    await ctx.db.select().from(kitTemplateLines),
    await ctx.db.select().from(kitTemplateProducts),
    await ctx.db.select().from(kitTemplateCollections),
    await ctx.db
      .select({ orderId: orderLineItems.orderId, title: orderLineItems.title, quantity: orderLineItems.quantity })
      .from(orderLineItems)
      .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
      .where(gte(orders.placedAt, since)),
  ];
  const name = (id: string) => boxes.find((b) => b.id === id)?.name ?? null;
  const baskets = new Map<string, string[]>();
  for (const l of sold) baskets.set(l.orderId, [...(baskets.get(l.orderId) ?? []), `${l.quantity}× ${l.title}`]);
  const combos = new Map<string, number>();
  for (const b of baskets.values()) {
    const key = b.sort().join(" + ");
    combos.set(key, (combos.get(key) ?? 0) + 1);
  }
  return {
    boxRules: (await getSetting(ctx.db, "warehouse")).boxRules,
    boxMemory: (await listBoxMemory(ctx.db)).map(({ goods, boxId }) => ({ goods, box: name(boxId) })),
    // Поля товарів, які магазин заповнює в Shopify: лише назви й кількості.
    shopifyFields: fields?.fields.map((f) => ({ ...f })) ?? null,
    products: goods.map((p) => ({
      title: p.title,
      handle: p.handle,
      status: p.status,
      collections: inCollections.filter((c) => c.productId === p.id).map((c) => c.title),
      variants: variants
        .filter((v) => v.productId === p.id && v.removedAt === null)
        .map((v) => ({ v, e: effectiveVariant(v) }))
        .map(({ v, e }) => ({ title: v.title, sku: v.sku, shopifyGrams: v.weightGrams, grams: e.weightGrams, sizeMm: [e.lengthMm, e.widthMm, e.heightMm], hs: e.hsCode, hsManual: e.overriddenFields.includes("hsCode"), material: e.material, description: e.customsDescription })),
    })),
    boxes: boxes.map((b) => ({ code: b.code, name: b.name, kind: b.kind, active: b.active, innerMm: [b.innerLengthMm, b.innerWidthMm, b.innerHeightMm], maxGrams: b.maxWeightGrams, tareGrams: b.tareWeightGrams })),
    templates: templates.map((t) => ({
      name: t.name,
      appliesTo: t.appliesTo,
      active: t.active,
      lines: lines.filter((l) => l.templateId === t.id).map((l) => ({ material: name(l.materialId), quantity: l.quantity, per: l.per })),
      products: byProduct.filter((x) => x.templateId === t.id).map((x) => goods.find((g) => g.id === x.productId)?.title ?? null),
      collections: byCollection.filter((x) => x.templateId === t.id).length,
    })),
    orders: baskets.size,
    combos: [...combos].sort((a, b) => b[1] - a[1]).map(([goodsList, n]) => ({ n, goods: goodsList })),
  };
}

/** HS-коди й матеріал, які магазин уже вписав у поля товарів Shopify (лише читання Admin API). */
export async function productFieldValues(ctx: RequestContext) {
  const [fields, shop] = [await loadShopifyProductFields(ctx.db), await boundShop(ctx.db)];
  if (!fields || !shop) return { found: false };
  const goods = await ctx.db.select({ gid: products.shopifyProductId, title: products.title }).from(products);
  const admin = await adminClientFor(shop);
  const rows = await readCustomsFieldValues(admin, fields.fields);
  const texts: Array<{ title: string; status: string; text: string }> = [];
  for (let after: string | null = null, page = 0; page < 10; page++) {
    const { products: list }: { products: GqlPage<{ title: string; status: string; descriptionHtml: string }> } = await admin(PRODUCT_TEXTS_QUERY, { first: PRODUCT_TEXTS_PAGE_SIZE, after });
    texts.push(...list.nodes.map((n) => ({ title: n.title, status: n.status, text: n.descriptionHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 3000) })));
    if (!list.pageInfo.hasNextPage || !list.pageInfo.endCursor) break;
    after = list.pageInfo.endCursor;
  }
  return { found: true, texts, products: rows.map((r) => ({ title: goods.find((g) => g.gid === r.productId)?.title ?? null, values: r.values })) };
}

/** Адреса реєстрації одержувача в накладних кабінету (за країнами) проти адреси доставки: лише кількості. */
export async function registrationUse(ctx: RequestContext, input: { pages: number }) {
  const client = cabinetClient(ctx);
  if (!client) return { found: false };
  const countries: Record<string, Record<string, number>> = {};
  const fields = new Set<string>();
  for (let page = 1; page <= input.pages; page++) {
    const res = await client.request<{ items?: unknown[] }>("GET", "/shipments", undefined, { query: { limit: "100", page: String(page) } });
    if (res.status !== 200 || !Array.isArray(res.body?.items)) return { found: false, page, status: res.status };
    for (const raw of res.body.items) {
      const r = registrationAddressUse(raw);
      for (const f of recipientFieldNames(raw)) fields.add(f);
      if (!r?.country) continue;
      const c = (countries[r.country] ??= {});
      for (const key of [r.use, ...r.differs.map((k) => `differs:${k}`)]) c[key] = (c[key] ?? 0) + 1;
    }
  }
  return { found: true, countries, recipientFields: [...fields].sort(), shopify: await orderExtraFields(ctx) };
}

/** Які додаткові поля й атрибути замовлень до DE / SK / HU / FR є в Shopify (лише назви): чи інший застосунок зберігав там адресу. */
async function orderExtraFields(ctx: RequestContext) {
  const shop = await boundShop(ctx.db);
  if (!shop) return null;
  const rows = await ctx.db
    .select({ gid: orders.shopifyOrderId })
    .from(orders)
    .where(and(inArray(orders.shipCountryCode, ["DE", "SK", "HU", "FR"]), eq(orders.fulfillmentStatus, "fulfilled"), isNotNull(orders.shopifyOrderId)))
    .orderBy(desc(orders.placedAt))
    .limit(ORDER_EXTRA_FIELDS_LIMIT);
  if (rows.length === 0) return { orders: 0, fields: {} };
  const admin = await adminClientFor(shop);
  const { nodes }: { nodes: Array<OrderExtraFields | null> } = await admin(ORDER_EXTRA_FIELDS_QUERY, { ids: rows.map((r) => r.gid) });
  const names: Record<string, number> = {};
  const count = (key: string) => (names[key] = (names[key] ?? 0) + 1);
  for (const n of nodes) {
    n?.metafields?.nodes.forEach((m) => count(`metafield ${m.namespace}.${m.key} (${m.type})`));
    n?.customAttributes?.forEach((a) => count(`attribute ${a.key}`));
  }
  return { orders: nodes.filter((n) => n !== null).length, fields: names };
}

const units = (s: ListedShipment) => s.items.map((i) => `${i.amount ?? "?"}× ${i.nameEng ?? i.name ?? "?"}`);

/** Посилки кабінету по рядку на накладну: розмір, вага, товари, а для зіставлених — замовлення та вага його товарів у Shopify. */
export async function packagingParcels(ctx: RequestContext, input: { pages: number }) {
  const client = cabinetClient(ctx);
  if (!client) return { found: false };
  const shipments: ListedShipment[] = [];
  for (let page = 1; page <= input.pages; page++) {
    const read = await readPage(client, page, 100);
    if (!read.ok) return { found: false, page, status: read.status };
    shipments.push(...read.page.items);
    if (read.page.lastPage !== null && page >= read.page.lastPage) break;
  }
  const seen = new Map(shipments.filter((s) => !s.deleted && isInternationalFromUkraine(s)).map((s, i) => [waybillRef(s, i), s]));
  const waybills = [...seen].map(([ref, s]) => ({
    ref,
    numbers: [s.number, ...s.parcels.map((p) => p.number)].filter((n): n is string => n !== null),
    clientOrder: s.clientOrder,
    customerNumber: s.customerNumber,
    country: s.recipientCountry,
    createdAt: s.createdAt,
  }));
  const context = await loadMatchContext(ctx.db, waybills, ctx.now());
  const matches = matchWaybillsToOrders({ ...context.input, waybills });
  const orderIds = [...new Set([...matches.values()].flatMap((m) => (m.kind === "matched" ? m.orderIds : [])))];
  const placed = orderIds.length ? await ctx.db.select({ id: orders.id, number: orders.orderNumber, placedAt: orders.placedAt }).from(orders).where(inArray(orders.id, orderIds)) : [];
  const items = await loadLineItemsByOrder(ctx.db, orderIds);
  return {
    found: true,
    read: shipments.length,
    rows: [...seen].map(([ref, s]) => {
      const m = matches.get(ref);
      const own = m?.kind === "matched" && m.orderIds.length === 1 ? placed.find((o) => o.id === m.orderIds[0]) : undefined;
      const lines = own ? (items.get(own.id) ?? []) : [];
      return {
        at: s.createdAt,
        status: s.status,
        country: s.recipientCountry,
        payer: s.payerType,
        contact: s.sender.name ? (/[А-Яа-яІіЇїЄє]/.test(s.sender.name) ? "cyr" : "lat") : null,
        incoterm: s.invoice?.incoterm ?? null,
        reference: s.clientOrder !== null,
        parcels: s.parcels.map((p) => ({ mm: [p.lengthMm, p.widthMm, p.heightMm].join("×"), grams: p.weightGrams })),
        itemGrams: s.items.reduce((sum, i) => sum + (i.actualWeight ?? 0), 0),
        items: units(s),
        hsCodes: s.items.map((i) => i.hsCode),
        materials: s.items.map((i) => i.materialEng),
        services: s.services.map((x) => x.name).filter((x) => x !== null),
        order: own
          ? { number: own.number, placedAt: own.placedAt, goods: lines.map((l) => `${l.quantity}× ${l.title}`), units: parcelGoods(lines).reduce((n, g) => n + g.quantity, 0), goodsGrams: parcelGoodsWeightGrams(lines) }
          : null,
      };
    }),
  };
}
