/**
 * Етап 8 (S8-2B): розділ «🏭 Склад» бота — склад і виробництво (простір "s", docs/stage8-design.md §8.3).
 *
 * Перегляд (warehouse.view; сервіси сторінок «Склад» / «Виробництво» дозволів не перевіряють — requirePermission
 * першим у кожному обробнику):
 *   s:m      меню розділу + лічильники відкритих попереджень (loadAlertSummary);
 *   s:q      запит назви / SKU / моделі / кольору (стан find) → пошук; s:find:<терміни…> — з текстової команди;
 *   s:it     картка позиції (getStockItemCard: доступно = на складі − резерв, резерв, брак, у виробництві, поріг, стан);
 *   s:res    резерви позиції (listItemReservations: номери замовлень, кількості, статуси — без даних покупців);
 *   s:low    низькі залишки (listStock із тими самими фільтрами, що команда low_stock, — сторінками по 10);
 *   s:mat    пакувальні матеріали (listMaterials з includeCosts: false — бот собівартість матеріалів не показує нікому);
 *   s:b      партії (listBatches: активні першими, без собівартості); s:bat — картка партії (getBatchDetail;
 *            собівартість — ЛИШЕ власнику: includeCosts = canFinance(actor, "view"), той самий шлях, що сторінка партії).
 * Зміни — лише з підтвердженням: s:nb (нова партія, production.manage; stock/new-batch.server.ts), s:rcv (приймання,
 * warehouse.receive; stock/receive.server.ts).
 */
import { can, requirePermission } from "~/domain/permissions";
import { formatIsoDate, formatMoney, formatNumber } from "~/lib/format";
import { businessDate } from "~/lib/periods";
import { canFinance } from "~/modules/finance/core/access.server";
import { listMaterials } from "~/modules/packaging/materials.server";
import { getBatchDetail, listBatches } from "~/modules/production/queries.server";
import { listItemReservations, listStock, loadAlertSummary, getStockItemCard } from "~/modules/warehouse/stock.server";
import { NS, VERBS } from "../callbacks";
import { MESSENGER_LIMITS } from "../constants";
import { extractProductTerms, sanitizeTerms } from "../interpreter/products";
import { button, card, esc, kv, layoutButtons, menuButton, note, pageLabel, paginate, pagerRow, parsePage, respond } from "../render";
import { clearStateFor, setStateFor } from "../state.server";
import type { ActionDefinition, BotReply, BotRequest, ConversationState, OutButton, Screen } from "../types";
import { STOCK_NS, STOCK_STEPS, SV, buttonLabel, stockRoute, uuidArg, variantLabel } from "../stock/common";
import { PRODUCTION_CREATE_ACTION, newBatchInput, newBatchVerb } from "../stock/new-batch.server";
import { RECEIVE_ACTIONS, receiveInput, receiveVerb } from "../stock/receive.server";
import { itemCardReply, notFoundReply, prompt, searchFlow, staleReply, stockBack, toItemButton } from "../stock/views.server";

const PAGE = MESSENGER_LIMITS.listPageSize;
/** Стани низького залишку (як команда складу low_stock): від'ємний, продано більше, немає, мало. */
const LOW_STATUSES = ["negative", "oversold", "out", "low"] as const;
/** Позицій партії в картці (решта — «… ще N»). */
const BATCH_CARD_LINES = 8;

const n = (req: Pick<BotRequest, "locale">, v: number) => formatNumber(v, req.locale);

// ---------------------------------------------------------------------------------------------------------------
// Меню й пошук
// ---------------------------------------------------------------------------------------------------------------

async function stockHome(req: BotRequest): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  if (req.link.state?.ns === STOCK_NS) await clearStateFor(req);
  const t = req.t;
  const alerts = await loadAlertSummary(req.ctx.db, 0);
  const k = alerts.byKind;
  const lines = [
    alerts.total > 0
      ? esc(t("bot.stock.alerts", { low: n(req, k.low_stock), out: n(req, k.out_of_stock), oversold: n(req, k.oversold), negative: n(req, k.negative_on_hand) }))
      : esc(t("bot.stock.alertsNone")),
    alerts.materials > 0 ? esc(t("bot.stock.alertsMaterials", { count: n(req, alerts.materials) })) : null,
    esc(t("bot.stock.intro")),
  ];
  const actions: OutButton[] = [];
  if (can(req.actor, "production.manage")) actions.push(button(t("bot.stock.btn.newBatch"), stockRoute(SV.newBatch)));
  if (can(req.actor, "warehouse.receive")) actions.push(button(t("bot.stock.btn.receive"), stockRoute(SV.receive)));
  return respond(
    req,
    card(t("bot.stock.title"), lines),
    [
      [button(t("bot.stock.btn.search"), stockRoute(SV.askQuery)), button(t("bot.stock.btn.low"), stockRoute(SV.low))],
      [button(t("bot.stock.btn.materials"), stockRoute(SV.materials)), button(t("bot.stock.btn.batches"), stockRoute(SV.batches))],
      ...(actions.length > 0 ? [actions] : []),
      [menuButton(t)],
    ],
    note("s.m"),
  );
}

async function askQuery(req: BotRequest): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  await setStateFor(req, { ns: STOCK_NS, step: STOCK_STEPS.find, data: {} });
  const t = req.t;
  return prompt(req, card(t("bot.stock.search.title"), [esc(t("bot.stock.search.prompt"))]), t("bot.stock.search.placeholder"), { action: "s.q" }, [[stockBack(req)]]);
}

/**
 * Пошук залишків. inSearchState — запит, надісланий у стані пошуку після кнопки «Залишки (пошук)» (s:q): нічого не
 * знайдено → стан лишається (наступний текст — новий запит, /cancel — вийти). Текстова команда s:find — без стану (C3).
 */
function stockSearch(req: BotRequest, terms: readonly string[], inSearchState: boolean): Promise<BotReply> {
  return searchFlow(req, terms, {
    step: STOCK_STEPS.find,
    action: "s.find",
    title: req.t("bot.stock.search.title"),
    placeholder: req.t("bot.stock.search.placeholder"),
    route: (r) => stockRoute(SV.item, r.variantId),
    onSingle: (r) => itemCardReply(req, r.variantId),
    keepStateOnList: false,
    stateOnNone: inSearchState,
  });
}

/** s:find:<терміни…> — лише з текстових команд (терміни — interpreter/products.ts); нічого не знайдено — без стану. */
async function findByTerms(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const terms = sanitizeTerms(args);
  if (terms.length === 0) return askQuery(req);
  return stockSearch(req, terms, false);
}

async function stockInput(req: BotRequest, state: ConversationState, text: string): Promise<BotReply> {
  switch (state.step) {
    case STOCK_STEPS.find: {
      requirePermission(req.actor, "warehouse.view");
      const terms = extractProductTerms(text);
      if (terms.length === 0) {
        return prompt(req, esc(req.t("bot.stock.search.prompt")), req.t("bot.stock.search.placeholder"), { action: "s.find", outcome: "invalid" }, [[stockBack(req)]]);
      }
      return stockSearch(req, terms, true);
    }
    case STOCK_STEPS.nbFind:
    case STOCK_STEPS.nbQty:
    case STOCK_STEPS.nbDate:
      return newBatchInput(req, state, text);
    case STOCK_STEPS.rcvFind:
    case STOCK_STEPS.rcvQty:
    case STOCK_STEPS.rcvReason:
    case STOCK_STEPS.rcvGood:
    case STOCK_STEPS.rcvDefective:
    case STOCK_STEPS.rcvMaterialQty:
      return receiveInput(req, state, text);
    default:
      await clearStateFor(req);
      return staleReply(req, "s.input", "bot.stock.stateLost");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Позиція й резерви
// ---------------------------------------------------------------------------------------------------------------

async function item(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const id = uuidArg(args[0]);
  if (!id) return staleReply(req, "s.it");
  return itemCardReply(req, id);
}

async function reservations(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const id = uuidArg(args[0]);
  if (!id) return staleReply(req, "s.res");
  const c = await getStockItemCard(req.ctx.db, id);
  if (!c || c.kind !== "product") return notFoundReply(req, "s.res");
  const t = req.t;
  // Резерви — лише номери й статуси замовлень (сервіс не повертає даних покупців).
  const r = c.stockItemId ? await listItemReservations(req.ctx.db, c.stockItemId, 100) : { rows: [], total: 0, totalQty: 0 };
  const p = paginate(r.rows, parsePage(args[1]));
  const label = pageLabel(t, p.page, p.pageCount);
  const lines = [
    r.total === 0
      ? esc(t("bot.stock.res.empty"))
      : esc(t("bot.stock.res.summary", { qty: n(req, r.totalQty), orders: n(req, r.total) })),
    ...p.items.map((x) => esc(t("bot.stock.res.line", { order: x.orderNumber, qty: n(req, x.reservedQty), status: t(`status.${x.orderStatus}`) }))),
    r.total > r.rows.length ? esc(t("bot.stock.res.truncated", { shown: n(req, r.rows.length), total: n(req, r.total) })) : null,
    label ? esc(label) : null,
  ];
  const target = c.stockItemId ? { type: "stock_item" as const, id: c.stockItemId } : undefined;
  return respond(
    req,
    card(t("bot.stock.res.title", { item: variantLabel(c.title, c.variantTitle, 80) }), lines),
    [pagerRow(t, { ns: STOCK_NS, verb: SV.reservations, args: [id] }, p.page, p.pageCount), [toItemButton(req, id)]],
    note("s.res", "ok", target),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Низькі залишки й матеріали
// ---------------------------------------------------------------------------------------------------------------

async function lowStock(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const t = req.t;
  const filters = { statuses: [...LOW_STATUSES], tracking: ["opened" as const] };
  let page = parsePage(args[0]);
  let result = await listStock(req.ctx.db, filters, { sort: "status", limit: PAGE, offset: page * PAGE });
  const pageCount = Math.max(1, Math.ceil(result.total / PAGE));
  if (page > pageCount - 1) {
    page = pageCount - 1;
    result = await listStock(req.ctx.db, filters, { sort: "status", limit: PAGE, offset: page * PAGE });
  }
  if (result.total === 0) return respond(req, card(t("bot.stock.low.title"), [esc(t("bot.stock.low.empty"))]), [[stockBack(req)]], note("s.low"));
  const label = pageLabel(t, page, pageCount);
  const lines = [
    esc(t("bot.stock.low.total", { count: result.total })),
    ...result.rows.map((r) =>
      esc(t("bot.stock.low.line", { item: variantLabel(r.productTitle, r.variantTitle), available: n(req, r.available), threshold: n(req, r.threshold), status: t(`stockLevel.${r.status}`) })),
    ),
    label ? esc(label) : null,
  ];
  const buttons = result.rows.map((r) => button(buttonLabel(variantLabel(r.productTitle, r.variantTitle)), stockRoute(SV.item, r.variantId)));
  return respond(
    req,
    card(t("bot.stock.low.title"), lines),
    [...layoutButtons(buttons, req.caps, 2), pagerRow(t, { ns: STOCK_NS, verb: SV.low }, page, pageCount), [stockBack(req)]],
    note("s.low"),
  );
}

async function materials(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const t = req.t;
  // Собівартість матеріалів — лише сторінка власника; бот не показує її нікому (includeCosts: false).
  const { rows } = await listMaterials(req.ctx.db, { activity: "active" }, { includeCosts: false, now: req.ctx.now() });
  if (rows.length === 0) return respond(req, card(t("bot.stock.mat.title"), [esc(t("bot.stock.mat.empty"))]), [[stockBack(req)]], note("s.mat"));
  const p = paginate(rows, parsePage(args[0]));
  const label = pageLabel(t, p.page, p.pageCount);
  const lines = [
    ...p.items.map((m) =>
      esc(t("bot.stock.mat.line", { name: m.name, code: m.code, onHand: n(req, m.onHand), unit: t(`materialUnit.${m.unit}`), status: t(`stockLevel.${m.status}`) })),
    ),
    label ? esc(label) : null,
  ];
  const buttons = p.items.map((m) => button(buttonLabel(m.name), stockRoute(SV.item, m.id)));
  const receiveRow = can(req.actor, "warehouse.receive") ? [[button(t("bot.stock.btn.receiveMaterials"), stockRoute(SV.receive, "m"))]] : [];
  return respond(
    req,
    card(t("bot.stock.mat.title"), lines),
    [...layoutButtons(buttons, req.caps, 2), pagerRow(t, { ns: STOCK_NS, verb: SV.materials }, p.page, p.pageCount), ...receiveRow, [stockBack(req)]],
    note("s.mat"),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Партії
// ---------------------------------------------------------------------------------------------------------------

async function batches(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const t = req.t;
  const today = businessDate(req.ctx.now());
  let page = parsePage(args[0]);
  // Без собівартості (перелік); активні першими — порядок сервісу сторінки «Виробництво».
  let list = await listBatches(req.ctx.db, {}, { today, includeCosts: false, limit: PAGE, offset: page * PAGE });
  const pageCount = Math.max(1, Math.ceil(list.total / PAGE));
  if (page > pageCount - 1) {
    page = pageCount - 1;
    list = await listBatches(req.ctx.db, {}, { today, includeCosts: false, limit: PAGE, offset: page * PAGE });
  }
  const newRow = can(req.actor, "production.manage") ? [[button(t("bot.stock.btn.newBatch"), stockRoute(SV.newBatch))]] : [];
  if (list.total === 0) return respond(req, card(t("bot.stock.b.title"), [esc(t("bot.stock.b.empty"))]), [...newRow, [stockBack(req)]], note("s.b"));
  const label = pageLabel(t, page, pageCount);
  const lines = [
    esc(t("bot.stock.b.total", { count: list.total })),
    ...list.rows.map((r) =>
      esc(
        [
          t("bot.stock.b.line", { number: r.number, status: t(`productionStatus.${r.status}`), ordered: n(req, r.totals.ordered), received: n(req, r.totals.received) }),
          r.plannedReadyDate ? t("bot.stock.b.planned", { date: formatIsoDate(r.plannedReadyDate, req.locale) }) : null,
          r.overdue ? t("bot.stock.b.overdue") : null,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    ),
    label ? esc(label) : null,
  ];
  const buttons = list.rows.map((r) => button(r.number, stockRoute(SV.batch, r.id)));
  return respond(
    req,
    card(t("bot.stock.b.title"), lines),
    [...layoutButtons(buttons, req.caps, 2), pagerRow(t, { ns: STOCK_NS, verb: SV.batches }, page, pageCount), ...newRow, [stockBack(req)]],
    note("s.b"),
  );
}

async function batchCard(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const id = uuidArg(args[0]);
  if (!id) return staleReply(req, "s.bat");
  const t = req.t;
  // Собівартість — той самий шлях, що сторінка партії: лише власник із finance.view (canFinance).
  const includeCosts = canFinance(req.actor, "view");
  const d = await getBatchDetail(req.ctx.db, id, { today: businessDate(req.ctx.now()), includeCosts });
  if (!d) return notFoundReply(req, "s.bat");
  const status = t(`productionStatus.${d.batch.status}`);
  const lines = [
    kv(t("bot.stock.bat.status"), d.batch.overdue ? `${status} · ${t("bot.stock.b.overdue")}` : status),
    kv(t("bot.stock.bat.planned"), d.batch.plannedReadyDate ? formatIsoDate(d.batch.plannedReadyDate, req.locale) : null),
    kv(t("bot.stock.bat.created"), formatIsoDate(businessDate(d.batch.createdAt), req.locale)),
    esc(t("bot.stock.bat.totals", { ordered: n(req, d.totals.ordered), received: n(req, d.totals.received), defective: n(req, d.totals.defective) })),
    esc(t(`bot.stock.bat.remaining.${d.remainderKind}`, { count: n(req, d.totals.remaining) })),
    esc(t("bot.stock.bat.linesTitle", { count: d.lines.length })),
    ...d.lines.slice(0, BATCH_CARD_LINES).map((l) =>
      esc(
        t("bot.stock.bat.line", {
          item: `${variantLabel(l.productTitle, l.variantTitle, 50)}${l.sku ? ` (${l.sku})` : ""}`,
          ordered: n(req, l.ordered),
          received: n(req, l.received),
          defective: n(req, l.defective),
        }),
      ),
    ),
    d.lines.length > BATCH_CARD_LINES ? esc(t("bot.stock.bat.moreLines", { count: n(req, d.lines.length - BATCH_CARD_LINES) })) : null,
    esc(t("bot.stock.bat.receipts", { count: d.receipts.length })),
  ];
  if (d.costs) {
    const s = d.costs.summary;
    // Відсутня сума — «—» (ніколи не 0); неповні ціни — окремий рядок.
    const money = (v: string | null) => (v && s.currency ? formatMoney(v, s.currency, req.locale) : "—");
    lines.push(kv(t("bot.stock.bat.cost"), t("bot.stock.bat.costValue", { total: money(s.total), perUnit: money(s.costPerGoodUnit) })));
    if (!s.complete) lines.push(esc(t("bot.stock.bat.costIncomplete")));
  }
  const receive = can(req.actor, "warehouse.receive") && d.allowed.receive && d.totals.remaining > 0 ? [[button(t("bot.stock.btn.receiveBatch"), stockRoute(SV.receive, "b", d.batch.id))]] : [];
  return respond(
    req,
    card(`🏭 ${d.batch.number} — ${d.batch.title}`, lines),
    [...receive, [{ text: t("bot.stock.btn.batches"), callback: stockRoute(SV.batches) }, stockBack(req)]],
    note("s.bat", "ok", { type: "production_batch", id: d.batch.id }),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Реєстрація
// ---------------------------------------------------------------------------------------------------------------

export const STOCK_SCREEN: Screen = {
  ns: NS.stock,
  requiredAny: ["warehouse.view"],
  verbs: {
    [VERBS.entry]: stockHome,
    [SV.askQuery]: askQuery,
    [SV.search]: findByTerms,
    [SV.item]: item,
    [SV.reservations]: reservations,
    [SV.low]: lowStock,
    [SV.materials]: materials,
    [SV.batches]: batches,
    [SV.batch]: batchCard,
    [SV.newBatch]: newBatchVerb,
    [SV.receive]: receiveVerb,
  },
  onStateInput: stockInput,
};

export const STOCK_ACTIONS: readonly ActionDefinition[] = [PRODUCTION_CREATE_ACTION as unknown as ActionDefinition, ...RECEIVE_ACTIONS];
