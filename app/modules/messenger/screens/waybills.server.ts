/**
 * Етап 8 (S8-2A): розділ «🚚 Накладні» бота (простір "w", docs/stage8-design.md §5.4, §5.6, §8.2, §8.4).
 *
 * - w:m — меню: «Створити всі доступні» (orders.bulk + waybills.create), «Стан масових операцій», «Інвойси / Етикетки
 *   черги пакування» (packing.perform), «Без накладної» (→ o:wait); стан перевізника (створення вимкнено — пояснення).
 * - w:new — одна накладна: сухий прогін (активна накладна, перевізник, дані відправника, computeBulkCandidates
 *   orders.revalidate + waybills.create) → тверда причина без кнопки підтвердження АБО підтвердження waybill.create.
 * - w:all — previewBulkOperation(waybills.create) → готові (перші 30 номерів), не ввійдуть за причинами → одне
 *   підтвердження bulk.waybills → confirmBulkOperation; w:bulk — стан операції (у демо — частина обробки «насосом»).
 * - w:rei / w:cnl — попередження → підтвердження waybill.reissue / waybill.cancel (дозволи — дії й сервісу).
 * - w:trk — стан відстеження й останні 5 подій (вільний текст перевізника — лише при on_request); w:trf — «Оновити»
 *   (відкладене читання tracking.refresh).
 * - w:doc / w:dl — документи замовлення (етикетка / інвойс / митна перевізника + власний PDF-інвойс), відкладене читання
 *   doc.send; w:inv / w:lbl — документи черги пакування частинами (doc.bulk_invoices / doc.bulk_labels). Документи
 *   містять персональні дані: при personalData = off — лише пояснення, де відкрити їх у застосунку.
 * Аргумент w:new / w:trk / w:doc може бути й номером замовлення (текстові команди S8-2B не знають id).
 */
import { can, requirePermission, type Permission } from "~/domain/permissions";
import { isOrderFulfilledInShopify, isShipped } from "~/domain/order-status";
import { previewBulkOperation } from "~/modules/bulk-operations/operations.server";
import { pumpDemoOperation } from "~/modules/bulk-operations/demo-pump.server";
import { getBulkOperationStatus } from "~/modules/bulk-operations/status.server";
import { availableDocumentKinds } from "~/modules/shipments/documents.server";
import { isReissuable } from "~/modules/shipments/reissue.server";
import type { BlockedReason } from "~/modules/shipments/waybill.server";
import { shopifyLinesPending } from "~/modules/shopify-sync/pending-lines.server";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { confirmationReply, startDeferredAction } from "../confirm.server";
import { backButton, bold, button, card, esc, kv, layoutButtons, menuButton, note, parsePage, respond } from "../render";
import type { BotReply, BotRequest, OutButton, Screen } from "../types";
import { VALIDATE_BEFORE_WAYBILL } from "../orders/actions.server";
import { DOCUMENT_ACTION, WAYBILL_ACTION } from "../orders/names";
import { blockedReasonText, cardButton, trackingButtons, trackingHtml } from "../orders/present";
import { findOrderByNumber, loadOrderState, loadShipmentWithOrder, loadTrackingView, waybillDryRun, type WaybillDryRun } from "../orders/queries.server";
import { bulkCodeLabel, docArgOfKind, isDocArg, orderNumberArg, statusLabel, uuidArg, waybillNumberText } from "../orders/view";
import { staleReply } from "./orders.server";

const ns = NS.waybills;
const V = VERBS.waybills;
/** Номерів готових замовлень у перегляді масового створення (решта — «… і ще N»). */
const BULK_NUMBERS_SHOWN = 30;

const route = (verb: string, ...args: Array<string | number>) => encodeRoute(ns, verb, ...args);
const homeRoute = () => route(VERBS.entry);
const orderTarget = (id: string) => ({ type: "order" as const, id });
const shipmentTarget = (id: string) => ({ type: "shipment" as const, id });

const BLOCKED_REASONS: ReadonlySet<string> = new Set<BlockedReason | "waybill_active">([
  "validation",
  "status",
  "automation_paused",
  "shipper_incomplete",
  "no_carrier",
  "carrier_not_configured",
  "in_progress",
  "shopify_lines_pending",
  "fulfilled_in_shopify",
  "waybill_active",
]);

/** id замовлення з аргументу (uuid або номер). Немає — відповідь «застаріла кнопка» / «не знайдено». */
async function resolveOrder(req: BotRequest, arg: string | undefined, action: string): Promise<string | BotReply> {
  const id = uuidArg(arg);
  if (id) return id;
  const number = orderNumberArg(arg);
  if (!number) return staleReply(req, action);
  const found = await findOrderByNumber(req.ctx, number);
  if (found) return found.id;
  return respond(req, esc(req.t("bot.orders.notFound", { number: `#${number}` })), [[menuButton(req.t)]], note(action, "not_found"));
}

function has(req: BotRequest, ...permissions: Permission[]): boolean {
  return permissions.every((p) => can(req.actor, p));
}

// ---------------------------------------------------------------------------------------------------------------
// Меню розділу
// ---------------------------------------------------------------------------------------------------------------

async function waybillsHome(req: BotRequest): Promise<BotReply> {
  const t = req.t;
  const adapter = req.ctx.carriers.getDefault();
  const lines = [
    esc(t("bot.waybills.intro")),
    adapter ? kv(t("bot.waybills.carrier"), adapter.displayName) : esc(t("bot.waybills.blocked.no_carrier")),
    adapter && !adapter.capabilities.createShipment
      ? esc(blockedReasonText(t, req.locale, req.actor, "carrier_not_configured", { carrier: adapter.displayName }))
      : null,
    adapter?.mode === "test" ? esc(t("bot.waybills.testMode")) : null,
  ];
  const rows: OutButton[][] = [];
  if (has(req, "orders.bulk", "waybills.create")) rows.push([button(t("bot.waybills.btn.createAll"), route(V.createAll))]);
  rows.push([button(t("bot.waybills.btn.bulkStatus"), route(V.bulkStatus))]);
  if (has(req, "packing.perform")) rows.push([button(t("bot.waybills.btn.invoices"), route(V.allInvoices)), button(t("bot.waybills.btn.labels"), route(V.allLabels))]);
  rows.push([button(t("bot.waybills.btn.waiting"), encodeRoute(NS.orders, VERBS.orders.waiting))]);
  rows.push([menuButton(t)]);
  return respond(req, card(t("bot.waybills.title"), lines), rows, note("w.m"));
}

// ---------------------------------------------------------------------------------------------------------------
// Одна накладна
// ---------------------------------------------------------------------------------------------------------------

/** Текст причини за кодом сухого прогону (blocked.<причина>) — текст createWaybill або підпис коду масових операцій. */
function codeReason(req: BotRequest, code: string | null): string {
  const t = req.t;
  if (!code) return t("bot.waybills.blocked.validation");
  const reason = code.startsWith("blocked.") ? code.slice("blocked.".length) : code;
  return BLOCKED_REASONS.has(reason)
    ? blockedReasonText(t, req.locale, req.actor, reason as BlockedReason | "waybill_active")
    : bulkCodeLabel(t, code);
}

interface HardBlock {
  text: string;
  buttons: OutButton[][];
}

/** Тверда причина, з якої накладну зараз не створити (без кнопки підтвердження); null — можна підтверджувати. */
function hardBlock(req: BotRequest, d: WaybillDryRun): HardBlock | null {
  const t = req.t;
  const o = d.order;
  const back = [[cardButton(t, o.id)]];
  if (d.active) {
    if (d.active.status === "created") {
      return {
        text: t("bot.waybills.block.exists", { number: waybillNumberText(req.policy.personalData, d.active.waybillNumber) }),
        buttons: [
          [
            button(t("bot.orders.btn.documents"), route(V.documents, o.id)),
            button(t("bot.orders.btn.tracking"), route(V.tracking, o.id)),
          ],
          ...back,
        ],
      };
    }
    return { text: t(d.active.status === "creating" ? "bot.orders.err.waybillInProgress" : "bot.orders.err.waybillResolveFirst"), buttons: back };
  }
  if (!d.carrier) return { text: blockedReasonText(t, req.locale, req.actor, "no_carrier"), buttons: back };
  if (!d.carrier.canCreate) return { text: blockedReasonText(t, req.locale, req.actor, "carrier_not_configured", { carrier: d.carrier.name }), buttons: back };
  if (d.missingShipper.length > 0) {
    return { text: blockedReasonText(t, req.locale, req.actor, "shipper_incomplete", { fields: d.missingShipper.join(", ") }), buttons: back };
  }
  const fix = [
    [
      button(t("bot.orders.btn.check"), encodeRoute(NS.orders, VERBS.orders.check, o.id)),
      ...(can(req.actor, "orders.edit") ? [button(t("bot.orders.btn.edit"), encodeRoute(NS.orders, VERBS.orders.editMenu, o.id))] : []),
    ],
    ...back,
  ];
  if (o.status === "awaiting_review") {
    if (d.create.ready) return null;
    return { text: codeReason(req, d.create.code), buttons: d.create.code === "blocked.validation" ? fix : back };
  }
  if (VALIDATE_BEFORE_WAYBILL.includes(o.status)) {
    if (!can(req.actor, "orders.edit")) return { text: t("bot.waybills.block.needsCheck"), buttons: back };
    if (!d.revalidate.ready) return { text: codeReason(req, d.revalidate.code), buttons: back };
    if (d.revalidate.stillBlocking) return { text: t("bot.waybills.blocked.validation"), buttons: fix };
    if (d.carrierRejected) return { text: t("bot.waybills.block.carrierRejected"), buttons: fix };
    if (shopifyLinesPending(o)) return { text: blockedReasonText(t, req.locale, req.actor, "shopify_lines_pending"), buttons: back };
    if (isOrderFulfilledInShopify(o)) return { text: blockedReasonText(t, req.locale, req.actor, "fulfilled_in_shopify"), buttons: back };
    return null;
  }
  return { text: blockedReasonText(t, req.locale, req.actor, "status", { status: o.status }), buttons: back };
}

async function createOne(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  if (args.length !== 1) return staleReply(req, "w.new");
  const resolved = await resolveOrder(req, args[0], "w.new");
  if (typeof resolved !== "string") return resolved;
  requirePermission(req.actor, "waybills.create");
  const t = req.t;
  const d = await waybillDryRun(req.ctx, resolved);
  const o = d.order;
  const head = t("bot.waybills.new.title", { number: o.orderNumber });
  const status = kv(t("bot.orders.card.status"), statusLabel(t, o.status));
  const blocked = hardBlock(req, d);
  if (blocked) return respond(req, card(head, [status, esc(blocked.text)]), blocked.buttons, note("w.new", "refused", orderTarget(o.id)));
  const lines = [
    status,
    kv(t("bot.waybills.carrier"), d.carrier?.name ?? "—"),
    VALIDATE_BEFORE_WAYBILL.includes(o.status) ? esc(t("bot.waybills.new.validateFirst")) : esc(t("bot.waybills.new.ready")),
    d.carrier?.mode === "test" ? esc(t("bot.waybills.testMode")) : null,
    esc(t("bot.waybills.new.confirmNote")),
  ];
  return confirmationReply(req, { action: WAYBILL_ACTION.create, payload: { orderId: o.id }, html: card(head, lines), journalAction: "w.new" });
}

// ---------------------------------------------------------------------------------------------------------------
// Масове створення
// ---------------------------------------------------------------------------------------------------------------

async function createAll(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  if (args.length > 0) return staleReply(req, "w.all");
  const t = req.t;
  const preview = await previewBulkOperation(req.ctx, { kind: "waybills.create", filter: {} });
  const reasons = preview.counts.blockedByReason.map((r) => `• ${esc(bulkCodeLabel(t, r.code))}: ${r.count}`);
  const blockedBlock = preview.counts.blocked > 0 ? [bold(t("bot.waybills.all.blocked", { count: preview.counts.blocked })), ...reasons].join("\n") : null;
  if (!preview.operationId || !preview.idsSha256 || preview.version === null) {
    return respond(
      req,
      card(t("bot.waybills.all.title"), [esc(t("bot.waybills.all.none")), esc(t("bot.waybills.all.noneHint")), blockedBlock]),
      [[button(t("bot.waybills.btn.waiting"), encodeRoute(NS.orders, VERBS.orders.waiting))], [backButton(t, homeRoute()), menuButton(t)]],
      note("w.all", "refused"),
    );
  }
  const numbers = preview.readyOrders.map((o) => o.orderNumber);
  const shown = numbers.slice(0, BULK_NUMBERS_SHOWN).join(", ");
  const more = numbers.length > BULK_NUMBERS_SHOWN ? ` ${t("bot.waybills.all.more", { count: numbers.length - BULK_NUMBERS_SHOWN })}` : "";
  const adapter = req.ctx.carriers.getDefault();
  const lines = [
    kv(t("bot.waybills.all.ready"), preview.itemCount),
    esc(`${shown}${more}`),
    blockedBlock,
    preview.counts.overflow > 0 ? esc(t("bot.waybills.all.overflow", { count: preview.counts.overflow })) : null,
    adapter?.mode === "test" ? esc(t("bot.waybills.testMode")) : null,
    esc(t("bot.waybills.all.confirmNote")),
  ];
  return confirmationReply(req, {
    action: WAYBILL_ACTION.bulkCreate,
    payload: { operationId: preview.operationId, idsSha256: preview.idsSha256, version: preview.version },
    html: card(t("bot.waybills.all.confirmTitle", { count: preview.itemCount }), lines),
    journalAction: "w.all",
  });
}

async function bulkStatus(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const t = req.t;
  const operationId = args.length === 0 ? null : uuidArg(args[0]);
  if (args.length > 1 || (args.length === 1 && !operationId)) return staleReply(req, "w.bulk");
  let view = await getBulkOperationStatus(req.ctx, operationId ? { operationId } : {});
  const back = [[backButton(t, homeRoute()), menuButton(t)]];
  if (!view) {
    return respond(req, card(t("bot.waybills.bulk.title"), [esc(t(operationId ? "bot.waybills.bulk.notFound" : "bot.waybills.bulk.none"))]), back, note("w.bulk", operationId ? "not_found" : "ok"));
  }
  // Демо: обробника черги немає — частина операції обробляється тим самим кодом, що фонове завдання (збережений актор).
  if (req.ctx.mode === "demo" && (view.status === "queued" || view.status === "running")) {
    await pumpDemoOperation(req.ctx, view.operationId);
    view = (await getBulkOperationStatus(req.ctx, { operationId: view.operationId })) ?? view;
  }
  const c = view.counts;
  const live = view.status === "queued" || view.status === "running";
  const lines = [
    kv(t("bot.waybills.bulk.kind"), t(`bulkOp.title.${view.kind}`)),
    kv(t("bot.waybills.bulk.status"), t(`bulkOp.status.${view.status}`)),
    kv(t("bot.waybills.bulk.total"), view.itemCount),
    kv(t("bot.waybills.bulk.done"), c.done),
    c.alreadyExists > 0 ? kv(t("bot.waybills.bulk.alreadyExists"), c.alreadyExists) : null,
    kv(t("bot.waybills.bulk.skipped"), c.skipped),
    kv(t("bot.waybills.bulk.failed"), c.failed),
    live ? kv(t("bot.waybills.bulk.pending"), c.pending) : null,
    view.skippedByReason.length > 0
      ? [bold(t("bot.waybills.bulk.skippedTitle")), ...view.skippedByReason.map((r) => `• ${esc(bulkCodeLabel(t, r.code))}: ${r.count}`)].join("\n")
      : null,
    view.failedSampleOrderNumbers.length > 0 ? kv(t("bot.waybills.bulk.failedSample"), view.failedSampleOrderNumbers.join(", ")) : null,
    view.errorCode ? esc(t("bot.waybills.bulk.stopped")) : null,
  ];
  const rows: OutButton[][] = [];
  if (live) rows.push([button(t("bot.waybills.bulk.refresh"), route(V.bulkStatus, view.operationId))]);
  rows.push(...back);
  // Без цілі bulk_operation у журналі: ціль має лише підтвердження bulk.waybills (за нею S8-3 надсилає підсумок).
  return respond(req, card(t("bot.waybills.bulk.title"), lines), rows, note("w.bulk"));
}

// ---------------------------------------------------------------------------------------------------------------
// Переоформлення й скасування
// ---------------------------------------------------------------------------------------------------------------

async function changeWaybill(req: BotRequest, args: readonly string[], kind: "reissue" | "cancel"): Promise<BotReply> {
  const action = kind === "reissue" ? "w.rei" : "w.cnl";
  const shipmentId = uuidArg(args[0]);
  if (!shipmentId || args.length !== 1) return staleReply(req, action);
  const t = req.t;
  const found = await loadShipmentWithOrder(req.ctx, shipmentId);
  if (!found) return respond(req, esc(t("bot.core.notFound")), [[menuButton(t)]], note(action, "not_found"));
  const { shipment, orderNumber, orderStatus } = found;
  const allowed =
    kind === "reissue"
      ? isReissuable(shipment, orderStatus)
      : shipment.status === "created" && Boolean(shipment.waybillNumber) && !shipment.handedOverAt && !isShipped(orderStatus);
  if (!allowed) {
    return respond(
      req,
      esc(t(kind === "reissue" ? "bot.waybills.err.reissueUnavailable" : "bot.waybills.err.notCancellable")),
      [[cardButton(t, shipment.orderId)]],
      note(action, "refused", shipmentTarget(shipment.id)),
    );
  }
  const number = waybillNumberText(req.policy.personalData, shipment.waybillNumber);
  return confirmationReply(req, {
    action: kind === "reissue" ? WAYBILL_ACTION.reissue : WAYBILL_ACTION.cancel,
    payload: { shipmentId: shipment.id },
    html: card(t(`bot.waybills.${kind}.title`, { number, order: orderNumber }), [esc(t(`bot.waybills.${kind}.warning`))]),
    journalAction: action,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Відстеження
// ---------------------------------------------------------------------------------------------------------------

async function tracking(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  if (args.length !== 1) return staleReply(req, "w.trk");
  const resolved = await resolveOrder(req, args[0], "w.trk");
  if (typeof resolved !== "string") return resolved;
  const view = await loadTrackingView(req.ctx, resolved);
  return respond(
    req,
    trackingHtml(req.t, req.locale, req.policy.personalData, view),
    trackingButtons(req.t, req.actor, view),
    note("w.trk", "ok", view.shipment ? shipmentTarget(view.shipment.id) : orderTarget(resolved)),
  );
}

async function trackingRefresh(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const shipmentId = uuidArg(args[0]);
  if (!shipmentId || args.length !== 1) return staleReply(req, "w.trf");
  return startDeferredAction(req, { action: WAYBILL_ACTION.trackingRefresh, payload: { shipmentId }, progressHtml: esc(req.t("bot.tracking.refreshing")) });
}

// ---------------------------------------------------------------------------------------------------------------
// Документи
// ---------------------------------------------------------------------------------------------------------------

/** Документи з персональними даними при personalData = off — лише пояснення (де відкрити документ у застосунку). */
function documentsOff(req: BotRequest, orderNumber: string | null, buttons: OutButton[][], action: string, target?: { type: "order"; id: string }): BotReply | null {
  if (req.policy.personalData !== "off") return null;
  const t = req.t;
  return respond(req, esc(t(orderNumber ? "bot.docs.personalOff" : "bot.docs.personalOffBulk", { number: orderNumber ?? "" })), buttons, note(action, "refused", target));
}

async function documents(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  if (args.length !== 1) return staleReply(req, "w.doc");
  const resolved = await resolveOrder(req, args[0], "w.doc");
  if (typeof resolved !== "string") return resolved;
  const t = req.t;
  const { order, active } = await loadOrderState(req.ctx, resolved);
  const back = [[cardButton(t, order.id)]];
  const off = documentsOff(req, order.orderNumber, back, "w.doc", orderTarget(order.id));
  if (off) return off;
  const kinds = active && active.status === "created" ? availableDocumentKinds(req.ctx, active) : [];
  const docButtons = [
    ...kinds.map((k) => button(t(`bot.docs.btn.${docArgOfKind(k)}`), route(V.sendDocument, order.id, docArgOfKind(k)))),
    button(t("bot.docs.btn.own_invoice"), route(V.sendDocument, order.id, "own_invoice")),
  ];
  return respond(
    req,
    card(t("bot.docs.title", { number: order.orderNumber }), [
      kinds.length === 0 ? esc(t("bot.docs.noCarrierDocs")) : null,
      esc(t("bot.docs.protectNote")),
    ]),
    [...layoutButtons(docButtons, req.caps, 2), ...back],
    note("w.doc", "ok", orderTarget(order.id)),
  );
}

async function sendDocument(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  const kind = args[1];
  if (!orderId || !isDocArg(kind) || args.length !== 2) return staleReply(req, "w.dl");
  const off = documentsOff(req, null, [[cardButton(req.t, orderId)]], "w.dl", orderTarget(orderId));
  if (off) return off;
  return startDeferredAction(req, { action: DOCUMENT_ACTION.send, payload: { orderId, kind }, progressHtml: esc(req.t("bot.docs.preparing")) });
}

async function queueDocuments(req: BotRequest, args: readonly string[], which: "invoices" | "labels"): Promise<BotReply> {
  const action = which === "invoices" ? "w.inv" : "w.lbl";
  if (args.length > 1 || (args.length === 1 && !/^\d{1,4}$/.test(args[0]!))) return staleReply(req, action);
  const off = documentsOff(req, null, [[backButton(req.t, homeRoute())]], action);
  if (off) return off;
  return startDeferredAction(req, {
    action: which === "invoices" ? DOCUMENT_ACTION.bulkInvoices : DOCUMENT_ACTION.bulkLabels,
    payload: { from: parsePage(args[0]) },
    progressHtml: esc(req.t("bot.docs.bulk.preparing")),
  });
}

export const WAYBILLS_SCREEN: Screen = {
  ns,
  requiredAny: ["orders.view"],
  verbs: {
    [VERBS.entry]: waybillsHome,
    [V.createOne]: createOne,
    [V.createAll]: createAll,
    [V.bulkStatus]: bulkStatus,
    [V.reissue]: (req, args) => changeWaybill(req, args, "reissue"),
    [V.cancel]: (req, args) => changeWaybill(req, args, "cancel"),
    [V.tracking]: tracking,
    [V.trackingRefresh]: trackingRefresh,
    [V.documents]: documents,
    [V.sendDocument]: sendDocument,
    [V.allInvoices]: (req, args) => queueDocuments(req, args, "invoices"),
    [V.allLabels]: (req, args) => queueDocuments(req, args, "labels"),
  },
};
