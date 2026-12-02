/**
 * Етап 8 (S8-2A): розділ «📦 Замовлення» бота (простір "o", docs/stage8-design.md §5.6, §7, §8.1).
 *
 * - o:m — меню розділу: «Нові (24 год)», «Чекають накладної», «Проблемні» (problems.view), «За номером», «За країною».
 * - Списки по 10 рядків зі сторінками «‹ ›»: рядок — «#1001 · DE · <статус> · ⚠️2» (БЕЗ персональних даних), кнопка
 *   рядка відкриває картку. Межа каналу — 8 рядків кнопок (TELEGRAM_CAPABILITIES), тому кнопки рядків — по 2 у ряд.
 * - o:num — точний пошук за номером (normalizeOrderNumber: 1001 / #1001); o:find — запит номера текстом (стан розмови).
 * - o:c — картка: номер, статус, країна, дата (Київ), кількість товарів, накладна (номер — повністю лише при
 *   personalData = on_request, інакше «•••1234»), відкриті проблеми (коди + короткі тексти без значень), затримка;
 *   кнопки — за дозволами й станом замовлення (сервер однаково перевіряє кожну дію); «📄 Документи» — на КОЖНІЙ картці
 *   (власний інвойс застосунку є завжди; документи перевізника — лише зі створеною накладною; фінальний огляд, E5).
 * - o:it — товари (назва ≤ 40, варіант, кількість); o:dlv — дані доставки: off → замасковано, on_request → повністю,
 *   новим повідомленням із protect і «Приховати».
 * - o:chk — сухий прогін перевірки (нічого не змінює) → «Застосувати перевірку» → підтвердження order.validate.
 * - o:ed / o:edf — редагування поля (orders.edit; лише до накладної): нове значення текстом (стан розмови) → «було →
 *   стане» (при off — замасковано) → підтвердження order.update_field → updateOrderData.
 * - o:sync — підтвердження order.resync → requestShopifyResync.
 * Будь-яка кнопка розділу скасовує незавершене введення цього розділу (ядро скасовує лише для інших розділів).
 * Аргумент o:c може бути й номером замовлення (текстові команди S8-2B не знають id).
 */
import { can, requirePermission } from "~/domain/permissions";
import { isShipped, type OrderStatus } from "~/domain/order-status";
import { normalizeOrderNumber } from "~/modules/commands/catalog";
import { effectiveLineQuantity } from "~/modules/inventory/quantities";
import type { OrderRow, ShipmentRow } from "~/modules/orders/repository.server";
import { VALIDATABLE_STATUSES } from "~/modules/orders/workflow.server";
import { queryProblems } from "~/modules/problems/problems.server";
import { isProblemCategory, PROBLEM_CATEGORIES, type ProblemCategory } from "~/modules/problems/categories";
import { isReissuable } from "~/modules/shipments/reissue.server";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { confirmationReply } from "../confirm.server";
import {
  backButton,
  bold,
  button,
  card,
  code,
  esc,
  formatDateKyiv,
  hideButton,
  italic,
  kv,
  layoutButtons,
  maskPhone,
  maskPostal,
  maskText,
  menuButton,
  messageReply,
  note,
  pageLabel,
  pagerRow,
  parsePage,
  personalValue,
  respond,
  truncate,
} from "../render";
import { clearStateFor, setStateFor } from "../state.server";
import type { BotReply, BotRequest, ConversationState, OutAction, OutButton, Screen, ScreenHandler } from "../types";
import { ORDER_ACTION } from "../orders/names";
import { cardButton } from "../orders/present";
import {
  checkDryRun,
  findOrderByNumber,
  listOrderPage,
  loadOrderCard,
  loadOrderState,
  topWaitingCountries,
  type OrderCard,
  type OrderListScope,
} from "../orders/queries.server";
import {
  CLEARABLE_FIELDS,
  bulkCodeLabel,
  countryArg,
  countryText,
  editFieldShown,
  editFieldValue,
  EDIT_FIELDS,
  isEditField,
  issueTitle,
  orderButtonText,
  orderNumberArg,
  orderRowText,
  parseEditValue,
  shipmentStatusLabel,
  statusLabel,
  uuidArg,
  waybillNumberText,
} from "../orders/view";

const ns = NS.orders;
const V = VERBS.orders;
/** Відкритих проблем на картці (решта — «… і ще N»). */
const CARD_ISSUES_SHOWN = 8;
/** Назва товару в переліку позицій. */
const ITEM_TITLE_MAX = 40;

const route = (verb: string, ...args: Array<string | number>) => encodeRoute(ns, verb, ...args);
const homeRoute = () => route(VERBS.entry);
const orderTarget = (id: string) => ({ type: "order" as const, id });

/** «Кнопка застаріла»: на натискання — сповіщення, на текстову команду — повідомлення. */
export function staleReply(req: BotRequest, action: string): BotReply {
  const text = req.t("bot.core.stale");
  if (req.event.kind === "callback") return { actions: [{ kind: "answer", callbackId: "", text, alert: true }], journal: note(action, "invalid") };
  return { actions: [{ kind: "message", html: esc(text) }], journal: note(action, "invalid") };
}

/** Навігація розділом скасовує незавершене введення цього розділу (o:find / o:ctry / o:edf ставлять його заново). */
function nav(handler: ScreenHandler): ScreenHandler {
  return async (req, args) => {
    if (req.link.state?.ns === ns) await clearStateFor(req);
    return handler(req, args);
  };
}

/** Повідомлення з персональними даними: заборона пересилання (protect) — для кожного нового повідомлення відповіді. */
function protectMessages(reply: BotReply): BotReply {
  return { ...reply, actions: reply.actions.map((a): OutAction => (a.kind === "message" ? { ...a, protect: true } : a)) };
}

/** id замовлення з аргументу: uuid або номер («1001», «#1001» — текстові команди). Немає — відповідь «не знайдено». */
async function resolveOrderArg(req: BotRequest, arg: string | undefined, action: string): Promise<string | BotReply> {
  const id = uuidArg(arg);
  if (id) return id;
  const number = orderNumberArg(arg);
  if (!number) return staleReply(req, action);
  const found = await findOrderByNumber(req.ctx, number);
  if (found) return found.id;
  return notFoundReply(req, number, action);
}

function notFoundReply(req: BotRequest, rawNumber: string, action: string): BotReply {
  const t = req.t;
  return respond(
    req,
    esc(t("bot.orders.notFound", { number: normalizeOrderNumber(rawNumber) })),
    [[button(t("bot.orders.btn.find"), route(V.askNumber)), backButton(t, homeRoute())]],
    note(action, "not_found"),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Меню розділу й списки
// ---------------------------------------------------------------------------------------------------------------

async function ordersHome(req: BotRequest): Promise<BotReply> {
  const t = req.t;
  const second: OutButton[] = [];
  if (can(req.actor, "problems.view")) second.push(button(t("bot.orders.btn.problems"), route(V.problems)));
  second.push(button(t("bot.orders.btn.find"), route(V.askNumber)));
  return respond(
    req,
    card(t("bot.orders.title"), [esc(t("bot.orders.intro"))]),
    [
      [button(t("bot.orders.btn.newest"), route(V.newest)), button(t("bot.orders.btn.waiting"), route(V.waiting))],
      second,
      [button(t("bot.orders.btn.country"), route(V.byCountry))],
      [menuButton(t)],
    ],
    note("o.m"),
  );
}

interface ListSpec {
  scope: OrderListScope;
  verb: string;
  /** Аргументи маршруту перед номером сторінки (країна). */
  args: string[];
  action: string;
  title: string;
  empty: string;
  extra?: string;
}

async function orderList(req: BotRequest, spec: ListSpec, pageArg: string | undefined): Promise<BotReply> {
  const t = req.t;
  const res = await listOrderPage(req.ctx, spec.scope, parsePage(pageArg));
  const label = pageLabel(t, res.page, res.pageCount);
  const rows = res.rows.map((r) => `• ${esc(orderRowText(t, r))}`);
  const html = card(spec.title, [
    esc([t("bot.orders.list.total", { count: res.total }), label].filter(Boolean).join(" · ")),
    spec.extra ? italic(spec.extra) : null,
    rows.length > 0 ? rows.join("\n") : esc(spec.empty),
    rows.length > 0 ? italic(t("bot.orders.list.hint")) : null,
  ]);
  const buttons: OutButton[][] = [
    ...layoutButtons(
      res.rows.map((r) => button(orderButtonText(r), route(V.card, r.id))),
      req.caps,
      2,
    ),
    pagerRow(t, { ns, verb: spec.verb, args: spec.args }, res.page, res.pageCount),
    [backButton(t, homeRoute()), menuButton(t)],
  ].filter((row) => row.length > 0);
  return respond(req, html, buttons, note(spec.action));
}

async function newest(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const t = req.t;
  return orderList(
    req,
    { scope: { kind: "newest" }, verb: V.newest, args: [], action: "o.new", title: t("bot.orders.list.newest"), empty: t("bot.orders.list.emptyNewest") },
    args[0],
  );
}

async function waiting(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const t = req.t;
  return orderList(
    req,
    { scope: { kind: "waiting" }, verb: V.waiting, args: [], action: "o.wait", title: t("bot.orders.list.waiting"), empty: t("bot.orders.list.emptyWaiting") },
    args[0],
  );
}

function countryList(req: BotRequest, country: string, pageArg: string | undefined): Promise<BotReply> {
  const t = req.t;
  return orderList(
    req,
    {
      scope: { kind: "country", country },
      verb: V.byCountry,
      args: [country],
      action: "o.ctry",
      title: t("bot.orders.list.country", { country: countryText(country, req.locale) }),
      empty: t("bot.orders.list.emptyCountry"),
      extra: t("bot.orders.list.countryNote"),
    },
    pageArg,
  );
}

async function byCountry(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const t = req.t;
  if (args.length > 0) {
    const country = countryArg(args[0]);
    if (!country || args.length > 2) return staleReply(req, "o.ctry");
    return countryList(req, country, args[1]);
  }
  const top = await topWaitingCountries(req.ctx);
  await setStateFor(req, { ns, step: "ctry", data: {} });
  return respond(
    req,
    card(t("bot.orders.country.title"), [
      esc(t("bot.orders.country.prompt")),
      top.length > 0 ? esc(t("bot.orders.country.top")) : esc(t("bot.orders.country.none")),
    ]),
    [
      ...layoutButtons(
        top.map((c) => button(`${c.country} (${c.count})`, route(V.byCountry, c.country, 0))),
        req.caps,
        3,
      ),
      [backButton(t, homeRoute()), menuButton(t)],
    ],
    note("o.ctry"),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Проблемні замовлення (problems.view)
// ---------------------------------------------------------------------------------------------------------------

function categoryLabel(req: BotRequest, category: ProblemCategory): string {
  return req.t(`problems.category.${category}`);
}

async function problems(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requirePermission(req.actor, "problems.view");
  const t = req.t;
  if (args.length === 0) {
    const summary = await queryProblems(req.ctx.db, { tab: "open", page: 1, pageSize: 1 });
    const categories = PROBLEM_CATEGORIES.filter((c) => summary.facets.categories[c] > 0);
    const lines = [
      summary.totalGroups > 0
        ? esc(t("bot.orders.problems.summary", { orders: summary.totalGroups, issues: summary.totalIssues }))
        : esc(t("bot.orders.problems.none")),
      categories.length > 0
        ? [bold(t("bot.orders.problems.byCategory")), ...categories.map((c) => `• ${esc(categoryLabel(req, c))}: ${summary.facets.categories[c]}`)].join("\n")
        : null,
    ];
    const buttons: OutButton[][] = [
      ...layoutButtons(
        [
          ...categories.map((c) => button(`${categoryLabel(req, c)} (${summary.facets.categories[c]})`, route(V.problems, c, 0))),
          ...(summary.totalGroups > 0 ? [button(t("bot.orders.problems.all", { count: summary.totalGroups }), route(V.problems, "all", 0))] : []),
        ],
        req.caps,
        2,
      ),
      [backButton(t, homeRoute()), menuButton(t)],
    ];
    return respond(req, card(t("bot.orders.problems.title"), lines), buttons, note("o.prob"));
  }
  const raw = args[0];
  const category = raw === "all" ? null : isProblemCategory(raw) ? raw : undefined;
  if (category === undefined || args.length > 2) return staleReply(req, "o.prob");
  const page = parsePage(args[1]);
  const res = await queryProblems(req.ctx.db, { tab: "open", category, page: page + 1, pageSize: 10 });
  const current = res.page - 1;
  const label = pageLabel(t, current, res.pages);
  const rows = res.groups.map((g) => {
    const head = [g.orderNumber ?? t("bot.orders.problems.noOrder"), (g.countryCode ?? "—").trim().toUpperCase() || "—", g.orderStatus ? statusLabel(t, g.orderStatus) : "—"].join(" · ");
    return `• ${esc(head)} · ❗${g.errorCount} ⚠️${g.warningCount}`;
  });
  const title = category ? t("bot.orders.problems.categoryTitle", { category: categoryLabel(req, category) }) : t("bot.orders.problems.allTitle");
  const html = card(title, [
    esc([t("bot.orders.list.total", { count: res.totalGroups }), label].filter(Boolean).join(" · ")),
    rows.length > 0 ? rows.join("\n") : esc(t("bot.orders.problems.none")),
    rows.length > 0 ? italic(t("bot.orders.list.hint")) : null,
  ]);
  const buttons: OutButton[][] = [
    ...layoutButtons(
      res.groups.flatMap((g) =>
        g.orderId ? [button(orderButtonText({ orderNumber: g.orderNumber ?? "—", countryCode: g.countryCode, status: g.orderStatus ?? "", openIssues: g.errorCount + g.warningCount }), route(V.card, g.orderId))] : [],
      ),
      req.caps,
      2,
    ),
    pagerRow(t, { ns, verb: V.problems, args: [raw ?? "all"] }, current, res.pages),
    [backButton(t, route(V.problems)), menuButton(t)],
  ].filter((row) => row.length > 0);
  return respond(req, html, buttons, note("o.prob"));
}

// ---------------------------------------------------------------------------------------------------------------
// Пошук за номером
// ---------------------------------------------------------------------------------------------------------------

async function byNumber(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const number = orderNumberArg(args[0]);
  if (!number || args.length !== 1) return staleReply(req, "o.num");
  const found = await findOrderByNumber(req.ctx, number);
  if (!found) return notFoundReply(req, number, "o.num");
  return showCard(req, found.id, "o.num");
}

async function askNumber(req: BotRequest): Promise<BotReply> {
  const t = req.t;
  await setStateFor(req, { ns, step: "find", data: {} });
  return {
    actions: [{ kind: "message", html: esc(t("bot.orders.find.prompt")), forceReply: { placeholder: t("bot.orders.find.placeholder") } }],
    journal: note("o.find"),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Картка
// ---------------------------------------------------------------------------------------------------------------

function canEditData(order: OrderRow, active: ShipmentRow | null): boolean {
  return VALIDATABLE_STATUSES.includes(order.status) && !active;
}

function cardHtml(req: BotRequest, c: OrderCard): string {
  const t = req.t;
  const o = c.order;
  const mode = req.policy.personalData;
  const units = c.items.reduce((sum, i) => sum + effectiveLineQuantity(i), 0);
  const waybill = c.active
    ? [shipmentStatusLabel(t, c.active.status), c.active.waybillNumber ? waybillNumberText(mode, c.active.waybillNumber) : null].filter(Boolean).join(" · ")
    : t("bot.orders.card.waybillNone");
  const issues = [...c.openIssues].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
  const issueLines = issues.slice(0, CARD_ISSUES_SHOWN).map((i) => `${i.severity === "error" ? "❗" : "⚠️"} ${code(i.code)} — ${esc(issueTitle(t, i.code))}`);
  if (issues.length > CARD_ISSUES_SHOWN) issueLines.push(esc(t("bot.orders.card.moreProblems", { count: issues.length - CARD_ISSUES_SHOWN })));
  return card(t("bot.orders.card.title", { number: o.orderNumber }), [
    kv(t("bot.orders.card.status"), statusLabel(t, o.status)),
    kv(t("bot.orders.card.country"), countryText(o.shipCountryCode, req.locale)),
    kv(t("bot.orders.card.placed"), formatDateKyiv(o.placedAt, req.locale)),
    kv(t("bot.orders.card.items"), t("bot.orders.card.itemsValue", { units, lines: c.items.length })),
    kv(t("bot.orders.card.waybill"), waybill),
    c.delayKind ? kv(t("bot.orders.card.delay"), t(`bot.orders.delay.${c.delayKind}`)) : null,
    o.automationPaused ? esc(t("bot.orders.card.paused")) : null,
    issues.length > 0 ? `${bold(t("bot.orders.card.problems"))}\n${issueLines.join("\n")}` : kv(t("bot.orders.card.problems"), t("bot.orders.card.problemsNone")),
  ]);
}

function cardButtons(req: BotRequest, c: OrderCard): OutButton[][] {
  const t = req.t;
  const a = req.actor;
  const o = c.order;
  const id = o.id;
  const rows: OutButton[][] = [[button(t("bot.orders.btn.items"), route(V.items, id)), button(t("bot.orders.btn.delivery"), route(V.delivery, id))]];
  // Документи — на кожній картці: власний PDF-інвойс застосунку доступний завжди (w:doc сам показує, що є).
  const documents = button(t("bot.orders.btn.documents"), encodeRoute(NS.waybills, VERBS.waybills.documents, id));
  const tracking = button(t("bot.orders.btn.tracking"), encodeRoute(NS.waybills, VERBS.waybills.tracking, id));
  const editable = canEditData(o, c.active);
  const s = c.active;
  if (editable) {
    rows.push([
      button(t("bot.orders.btn.check"), route(V.check, id)),
      ...(can(a, "orders.edit") ? [button(t("bot.orders.btn.edit"), route(V.editMenu, id))] : []),
    ]);
    rows.push([...(can(a, "waybills.create") ? [button(t("bot.orders.btn.createWaybill"), encodeRoute(NS.waybills, VERBS.waybills.createOne, id))] : []), documents]);
  } else if (s && s.status === "created") {
    rows.push([documents, tracking]);
    const change: OutButton[] = [];
    if (can(a, "waybills.manage") && can(a, "waybills.create") && isReissuable(s, o.status)) {
      change.push(button(t("bot.orders.btn.reissue"), encodeRoute(NS.waybills, VERBS.waybills.reissue, s.id)));
    }
    if (can(a, "waybills.manage") && s.waybillNumber && !s.handedOverAt && !isShipped(o.status)) {
      change.push(button(t("bot.orders.btn.cancelWaybill"), encodeRoute(NS.waybills, VERBS.waybills.cancel, s.id)));
    }
    if (change.length > 0) rows.push(change);
  } else if (!s && isShipped(o.status)) {
    rows.push([documents, tracking]);
  } else {
    rows.push([documents]);
  }
  if (can(a, "orders.edit")) rows.push([button(t("bot.orders.btn.sync"), route(V.resync, id))]);
  rows.push([backButton(t, homeRoute()), menuButton(t)]);
  return rows;
}

async function showCard(req: BotRequest, orderId: string, action: string): Promise<BotReply> {
  const c = await loadOrderCard(req.ctx, orderId);
  return respond(req, cardHtml(req, c), cardButtons(req, c), note(action, "ok", orderTarget(orderId)));
}

async function orderCard(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  if (args.length !== 1) return staleReply(req, "o.c");
  const id = await resolveOrderArg(req, args[0], "o.c");
  return typeof id === "string" ? showCard(req, id, "o.c") : id;
}

// ---------------------------------------------------------------------------------------------------------------
// Товари й дані доставки
// ---------------------------------------------------------------------------------------------------------------

async function items(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length !== 1) return staleReply(req, "o.it");
  const t = req.t;
  const c = await loadOrderCard(req.ctx, orderId);
  const lines = c.items.map((item, i) => {
    const qty = effectiveLineQuantity(item);
    const parts = [`${i + 1}. ${esc(truncate(item.title, ITEM_TITLE_MAX))}`];
    if (item.variantTitle) parts.push(` · ${esc(truncate(item.variantTitle, ITEM_TITLE_MAX))}`);
    parts.push(` — ${esc(t("bot.orders.items.qty", { count: item.quantity }))}`);
    if (qty !== item.quantity) parts.push(` ${esc(t("bot.orders.items.toShip", { count: qty }))}`);
    return parts.join("");
  });
  return respond(
    req,
    card(t("bot.orders.items.title", { number: c.order.orderNumber }), [lines.length > 0 ? lines.join("\n") : esc(t("bot.orders.items.none"))]),
    [[cardButton(t, orderId)]],
    note("o.it", "ok", orderTarget(orderId)),
  );
}

async function delivery(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length !== 1) return staleReply(req, "o.dlv");
  const t = req.t;
  const { order: o } = await loadOrderState(req.ctx, orderId);
  const name = [o.shipFirstName, o.shipLastName].filter((x) => x && x.trim()).join(" ");
  const title = t("bot.orders.delivery.title", { number: o.orderNumber });
  if (req.policy.personalData === "off") {
    const lines = [
      kv(t("bot.orders.delivery.recipient"), maskText(name)),
      o.shipCompany ? kv(t("field.shipping.company"), maskText(o.shipCompany)) : null,
      kv(t("field.shipping.address1"), maskText(o.shipAddress1)),
      o.shipAddress2 ? kv(t("field.shipping.address2"), maskText(o.shipAddress2)) : null,
      kv(t("field.shipping.city"), maskText(o.shipCity)),
      o.shipProvince ? kv(t("field.shipping.province"), maskText(o.shipProvince)) : null,
      kv(t("field.shipping.postalCode"), maskPostal(o.shipPostalCode)),
      kv(t("field.shipping.countryCode"), countryText(o.shipCountryCode, req.locale)),
      kv(t("field.shipping.phone"), maskPhone(o.shipPhone)),
      kv(t("field.contactPhone"), maskPhone(o.contactPhone)),
      esc(t("bot.orders.delivery.offNote")),
    ];
    return respond(req, card(title, lines), [[cardButton(t, orderId)]], note("o.dlv", "ok", orderTarget(orderId)));
  }
  const show = (v: string | null | undefined) => personalValue("on_request", v, maskText);
  const lines = [
    kv(t("bot.orders.delivery.recipient"), show(name)),
    o.shipCompany ? kv(t("field.shipping.company"), show(o.shipCompany)) : null,
    kv(t("field.shipping.address1"), show(o.shipAddress1)),
    o.shipAddress2 ? kv(t("field.shipping.address2"), show(o.shipAddress2)) : null,
    kv(t("field.shipping.city"), show(o.shipCity)),
    kv(t("field.shipping.province"), show(o.shipProvince)),
    kv(t("field.shipping.postalCode"), show(o.shipPostalCode)),
    kv(t("field.shipping.countryCode"), countryText(o.shipCountryCode, req.locale)),
    kv(t("field.shipping.phone"), show(o.shipPhone)),
    kv(t("field.contactPhone"), show(o.contactPhone)),
    esc(t("bot.orders.delivery.onNote")),
  ];
  return messageReply(card(title, lines), note("o.dlv", "ok", orderTarget(orderId)), { buttons: [[hideButton(t)]], protect: true });
}

// ---------------------------------------------------------------------------------------------------------------
// Перевірка (сухий прогін → підтвердження)
// ---------------------------------------------------------------------------------------------------------------

const VALIDATE_BEFORE_WAYBILL: readonly OrderStatus[] = ["paid", "needs_correction"];

async function check(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length > 2 || (args.length === 2 && args[1] !== "apply")) return staleReply(req, "o.chk");
  if (args[1] === "apply") return applyCheck(req, orderId);
  const t = req.t;
  const d = await checkDryRun(req.ctx, orderId);
  const lines: Array<string | null> = [esc(t("bot.orders.check.dryRun")), kv(t("bot.orders.card.status"), statusLabel(t, d.order.status))];
  if (!d.revalidate.ready) {
    lines.push(
      esc(
        d.revalidate.code === "blocked.waybill_active"
          ? t("bot.orders.check.activeWaybill")
          : t("bot.orders.check.notValidatable", { status: statusLabel(t, d.order.status) }),
      ),
    );
  } else {
    lines.push(
      d.autoFixRules.length > 0
        ? [bold(t("bot.orders.check.autoFixes")), ...d.autoFixRules.map((r) => `• ${esc(t(`autofix.${r}`))}`)].join("\n")
        : esc(t("bot.orders.check.noAutoFixes")),
      d.remaining.length > 0
        ? [
            bold(t("bot.orders.check.remaining")),
            ...d.remaining.map((i) => `${i.severity === "error" ? "❗" : "⚠️"} ${code(i.code)} — ${esc(issueTitle(t, i.code))}`),
          ].join("\n")
        : esc(t("bot.orders.check.noRemaining")),
    );
    if (d.create.ready) lines.push(esc(t("bot.orders.check.waybillReady")));
    else if (VALIDATE_BEFORE_WAYBILL.includes(d.order.status) && !d.revalidate.stillBlocking) lines.push(esc(t("bot.orders.check.waybillAfterCheck")));
    else if (d.create.code) lines.push(esc(t("bot.orders.check.waybillBlocked", { reason: bulkCodeLabel(t, d.create.code) })));
  }
  const buttons: OutButton[][] = [];
  if (d.revalidate.ready && can(req.actor, "orders.edit")) buttons.push([button(t("bot.orders.check.apply"), route(V.check, orderId, "apply"))]);
  buttons.push([cardButton(t, orderId)]);
  return respond(req, card(t("bot.orders.check.title", { number: d.order.orderNumber }), lines), buttons, note("o.chk", "ok", orderTarget(orderId)));
}

async function applyCheck(req: BotRequest, orderId: string): Promise<BotReply> {
  const t = req.t;
  const { order, active } = await loadOrderState(req.ctx, orderId);
  if (!canEditData(order, active)) {
    const text = active ? t("bot.orders.check.activeWaybill") : t("bot.orders.check.notValidatable", { status: statusLabel(t, order.status) });
    return respond(req, esc(text), [[cardButton(t, orderId)]], note("o.chk", "refused", orderTarget(orderId)));
  }
  return confirmationReply(req, {
    action: ORDER_ACTION.validate,
    payload: { orderId },
    html: card(t("bot.orders.check.confirmTitle", { number: order.orderNumber }), [esc(t("bot.orders.check.confirmNote"))]),
    journalAction: "o.chk",
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Редагування (orders.edit; лише до накладної)
// ---------------------------------------------------------------------------------------------------------------

/** Чому дані не редагуються (та сама послідовність, що в updateOrderData: накладна → статус); null — можна. */
function editRefusal(req: BotRequest, order: OrderRow, active: ShipmentRow | null): string | null {
  const t = req.t;
  if (active) {
    if (active.status === "creating") return t("bot.orders.err.waybillInProgress");
    if (active.status === "unknown") return t("bot.orders.err.waybillResolveFirst");
    return t("bot.orders.edit.activeWaybill");
  }
  if (!VALIDATABLE_STATUSES.includes(order.status)) return t("bot.orders.edit.notEditable", { status: statusLabel(t, order.status) });
  return null;
}

async function editMenu(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length !== 1) return staleReply(req, "o.ed");
  requirePermission(req.actor, "orders.edit");
  const t = req.t;
  const { order, active } = await loadOrderState(req.ctx, orderId);
  const title = t("bot.orders.edit.title", { number: order.orderNumber });
  const refusal = editRefusal(req, order, active);
  if (refusal) return respond(req, card(title, [esc(refusal)]), [[cardButton(t, orderId)]], note("o.ed", "refused", orderTarget(orderId)));
  return respond(
    req,
    card(title, [esc(t("bot.orders.edit.choose"))]),
    [...layoutButtons(EDIT_FIELDS.map((f) => button(t(`bot.orders.field.${f}`), route(V.editField, orderId, f))), req.caps, 2), [cardButton(t, orderId)]],
    note("o.ed", "ok", orderTarget(orderId)),
  );
}

async function editField(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  const field = args[1];
  if (!orderId || !isEditField(field) || args.length !== 2) return staleReply(req, "o.edf");
  requirePermission(req.actor, "orders.edit");
  const t = req.t;
  const { order, active } = await loadOrderState(req.ctx, orderId);
  const refusal = editRefusal(req, order, active);
  if (refusal) {
    return respond(req, card(t("bot.orders.edit.title", { number: order.orderNumber }), [esc(refusal)]), [[cardButton(t, orderId)]], note("o.edf", "refused", orderTarget(orderId)));
  }
  await setStateFor(req, { ns, step: "edit", data: { orderId, field, version: order.version } });
  const mode = req.policy.personalData;
  const fieldName = t(`bot.orders.fieldName.${field}`);
  const lines = [
    esc(t("bot.orders.edit.prompt", { field: fieldName })),
    kv(t("bot.orders.edit.current"), editFieldShown(mode, field, editFieldValue(order, field))),
    CLEARABLE_FIELDS.has(field) ? esc(t("bot.orders.edit.clearHint")) : null,
    esc(t("bot.orders.edit.cancelHint")),
  ];
  const buttons: OutButton[][] = [[button(t("bot.orders.edit.cancel"), route(V.card, orderId)), ...(mode === "on_request" ? [hideButton(t)] : [])]];
  return {
    actions: [
      {
        kind: "message",
        html: card(t("bot.orders.edit.title", { number: order.orderNumber }), lines),
        forceReply: { placeholder: t("bot.orders.edit.placeholder") },
        buttons,
        ...(mode === "on_request" ? { protect: true } : {}),
      },
    ],
    journal: note("o.edf", "ok", orderTarget(orderId)),
  };
}

/** Текст для поля в стані «edit»: перевірка довжини → «було → стане» → підтвердження order.update_field. */
async function editInput(req: BotRequest, state: ConversationState, text: string): Promise<BotReply> {
  const t = req.t;
  const orderId = typeof state.data.orderId === "string" ? uuidArg(state.data.orderId) : null;
  const field = state.data.field;
  const version = state.data.version;
  if (!orderId || !isEditField(field) || typeof version !== "number" || !Number.isInteger(version)) {
    await clearStateFor(req);
    return { actions: [{ kind: "message", html: esc(t("bot.core.stale")) }], journal: note("o.input", "invalid") };
  }
  const target = orderTarget(orderId);
  const parsed = parseEditValue(field, text);
  if (!parsed.ok) {
    return {
      actions: [
        {
          kind: "message",
          html: esc(t(parsed.reason === "empty" ? "bot.orders.edit.empty" : "bot.orders.edit.tooLong", { max: parsed.max })),
          forceReply: { placeholder: t("bot.orders.edit.placeholder") },
        },
      ],
      journal: note("o.input", "invalid", target),
    };
  }
  requirePermission(req.actor, "orders.edit");
  const { order, active } = await loadOrderState(req.ctx, orderId);
  const refusal = editRefusal(req, order, active) ?? (order.version !== version ? t("bot.orders.edit.conflict") : null);
  if (refusal) {
    await clearStateFor(req);
    return messageReply(esc(refusal), note("o.input", "refused", target), { buttons: [[cardButton(t, orderId)]] });
  }
  const mode = req.policy.personalData;
  const fieldName = t(`bot.orders.fieldName.${field}`);
  const before = editFieldShown(mode, field, editFieldValue(order, field));
  const after = parsed.value === "" ? t("bot.orders.edit.cleared") : editFieldShown(mode, field, parsed.value);
  const reply = await confirmationReply(req, {
    action: ORDER_ACTION.updateField,
    payload: { orderId, field, value: parsed.value, expectedVersion: version },
    html: card(t("bot.orders.edit.confirmTitle", { field: fieldName, number: order.orderNumber }), [
      kv(t("bot.orders.edit.was"), before),
      kv(t("bot.orders.edit.will"), after),
      mode === "off" ? esc(t("bot.orders.edit.masked")) : null,
      esc(t("bot.orders.edit.confirmNote")),
    ]),
    journalAction: "o.input",
    extraButtons: mode === "on_request" ? [[hideButton(t)]] : undefined,
  });
  await clearStateFor(req);
  return mode === "on_request" ? protectMessages(reply) : reply;
}

async function onStateInput(req: BotRequest, state: ConversationState, text: string): Promise<BotReply> {
  const t = req.t;
  switch (state.step) {
    case "find": {
      const number = orderNumberArg(text);
      if (!number) {
        return {
          actions: [{ kind: "message", html: esc(t("bot.orders.find.invalid")), forceReply: { placeholder: t("bot.orders.find.placeholder") } }],
          journal: note("o.input", "invalid"),
        };
      }
      await clearStateFor(req);
      return byNumber(req, [number]);
    }
    case "ctry": {
      const country = countryArg(text);
      if (!country) {
        // Номер замовлення замість коду країни — людина передумала: пошук за номером (як без стану розмови).
        const number = orderNumberArg(text);
        if (number) {
          await clearStateFor(req);
          return byNumber(req, [number]);
        }
        return { actions: [{ kind: "message", html: esc(t("bot.orders.country.invalid")) }], journal: note("o.input", "invalid") };
      }
      await clearStateFor(req);
      return countryList(req, country, undefined);
    }
    case "edit":
      return editInput(req, state, text);
    default:
      await clearStateFor(req);
      return { actions: [{ kind: "message", html: esc(t("bot.core.stale")) }], journal: note("o.input", "invalid") };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Повторна синхронізація з Shopify
// ---------------------------------------------------------------------------------------------------------------

async function resync(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length !== 1) return staleReply(req, "o.sync");
  const t = req.t;
  const { order } = await loadOrderState(req.ctx, orderId);
  return confirmationReply(req, {
    action: ORDER_ACTION.resync,
    payload: { orderId },
    html: card(t("bot.orders.sync.confirmTitle", { number: order.orderNumber }), [esc(t("bot.orders.sync.confirmNote"))]),
    journalAction: "o.sync",
  });
}

export const ORDERS_SCREEN: Screen = {
  ns,
  requiredAny: ["orders.view"],
  verbs: {
    [VERBS.entry]: nav(ordersHome),
    [V.newest]: nav(newest),
    [V.waiting]: nav(waiting),
    [V.problems]: nav(problems),
    [V.byCountry]: nav(byCountry),
    [V.byNumber]: nav(byNumber),
    [V.askNumber]: nav(askNumber),
    [V.card]: nav(orderCard),
    [V.items]: nav(items),
    [V.delivery]: nav(delivery),
    [V.check]: nav(check),
    [V.editMenu]: nav(editMenu),
    [V.editField]: nav(editField),
    [V.resync]: nav(resync),
  },
  onStateInput,
};
