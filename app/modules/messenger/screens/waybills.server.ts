/**
 * Етап 8 (S8-2A): розділ «🚚 Накладні» бота (простір "w", docs/stage8-design.md §5.4, §5.6, §8.2, §8.4).
 *
 * - w:m — меню: «Створити всі доступні» (orders.bulk + waybills.create), «Стан масових операцій», «Інвойси / Етикетки
 *   черги пакування» (packing.perform), «Без накладної» (→ o:wait); стан перевізника (створення вимкнено — пояснення).
 * - w:new — одна накладна: сухий прогін (активна накладна, перевізник, дані відправника, computeBulkCandidates
 *   orders.revalidate + waybills.create, накладна, зроблена поза застосунком) → тверда причина без кнопки підтвердження
 *   АБО підтвердження waybill.create. Дозволити другу накладну можна лише на сторінці замовлення (власник).
 * - w:all — previewBulkOperation(waybills.create) → готові (перші 30 номерів), не ввійдуть за причинами → одне
 *   підтвердження bulk.waybills → confirmBulkOperation; w:bulk — стан операції (у демо — частина обробки «насосом»).
 *   Оплачені, заблоковані статусом (не перевірені), — кнопка «🔍 Перевірити оплачені (N)» → w:all:chk (аргумент того
 *   самого дієслова): previewBulkOperation(orders.revalidate, status = paid — як /bulk/orders.revalidate?status=paid
 *   етапу 7) → одне підтвердження bulk.revalidate → потім «Створити всі доступні» (фінальний огляд, C1).
 * - w:rei / w:cnl — попередження → підтвердження waybill.reissue / waybill.cancel (дозволи — дії й сервісу); запаковане
 *   замовлення — окреме попередження («Розпакувати» в застосунку; C4).
 * - w:trk — стан відстеження й останні 5 подій (вільний текст перевізника — лише при on_request, і тоді — НОВИМ
 *   повідомленням із protect і «Приховати», B2); w:trf — «Оновити» (відкладене читання tracking.refresh).
 * - w:doc / w:dl — документи замовлення (етикетка / інвойс / митна перевізника + власний PDF-інвойс), відкладене читання
 *   doc.send; w:inv / w:lbl без номера частини — ПЕРЕГЛЯД (замовлень у черзі, частин, попередження про персональні дані)
 *   з кнопкою «📤 Надіслати (N частин)» → w:inv:0 / w:lbl:0 — документи черги пакування частинами (doc.bulk_invoices /
 *   doc.bulk_labels; B1 / C2: персональні дані — лише на явний запит кнопкою). Документи містять персональні дані: при
 *   personalData = off — лише пояснення, де відкрити їх у застосунку.
 * Аргумент w:new / w:trk / w:doc може бути й номером замовлення (текстові команди S8-2B не знають id).
 */
import { can, requirePermission, type Permission } from "~/domain/permissions";
import { isOrderFulfilledInShopify, isShipped } from "~/domain/order-status";
import { missingKindPermissions, previewBulkOperation, type BulkPreview } from "~/modules/bulk-operations/operations.server";
import { pumpDemoOperation } from "~/modules/bulk-operations/demo-pump.server";
import { getBulkOperationStatus } from "~/modules/bulk-operations/status.server";
import type { BulkFilter } from "~/modules/commands/catalog";
import { availableDocumentKinds } from "~/modules/shipments/documents.server";
import { externalBlock, externalWaybillCheck, savedCabinet } from "~/modules/shipments/external-waybills.server";
import { isReissuable } from "~/modules/shipments/reissue.server";
import type { BlockedReason } from "~/modules/shipments/waybill.server";
import { shopifyLinesPending } from "~/modules/shopify-sync/pending-lines.server";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { confirmationReply, startDeferredAction } from "../confirm.server";
import { backButton, bold, button, card, esc, kv, layoutButtons, menuButton, note, parsePage, respond } from "../render";
import type { BotReply, BotRequest, OutButton, Screen } from "../types";
import { VALIDATE_BEFORE_WAYBILL } from "../orders/actions.server";
import { DOCUMENT_PARTS_PER_RUN, planQueueDocuments, type QueueDocuments } from "../orders/documents.server";
import { DOCUMENT_ACTION, ORDER_ACTION, WAYBILL_ACTION } from "../orders/names";
import {
  blockedReasonText,
  carrierLabel,
  cardButton,
  protectedTrackingMessage,
  trackingButtons,
  trackingHtml,
  trackingShowsDetails,
} from "../orders/present";
import { findOrderByNumber, loadOrderState, loadShipmentWithOrder, loadTrackingView, waybillDryRun, type WaybillDryRun } from "../orders/queries.server";
import { bulkCodeLabel, docArgOfKind, isDocArg, orderNumberArg, statusLabel, uuidArg, waybillNumberText } from "../orders/view";
import { staleReply } from "./orders.server";

const ns = NS.waybills;
const V = VERBS.waybills;
/** Номерів готових замовлень у перегляді масового створення (решта — «… і ще N»). */
const BULK_NUMBERS_SHOWN = 30;
/** Аргумент w:all: масова перевірка оплачених замовлень перед накладними (дієслово те саме — нових дієслів немає). */
export const CHECK_PAID_ARG = "chk";
/** «Оплачені» — той самий фільтр, що сторінка /bulk/orders.revalidate?status=paid етапу 7 (bulkFilterConditions). */
const PAID_FILTER: BulkFilter = { status: ["paid"] };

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
  "substitute_data",
  "external_waybill_exists",
  "possible_external_waybill",
  "duplicate_check_unavailable",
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
    adapter ? kv(t("bot.waybills.carrier"), carrierLabel(t, adapter)) : esc(t("bot.waybills.blocked.no_carrier")),
    adapter && !adapter.capabilities.createShipment
      ? esc(blockedReasonText(t, req.locale, req.actor, "carrier_not_configured", { carrier: carrierLabel(t, adapter) }))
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
function codeReason(req: BotRequest, code: string | null, params?: Record<string, string>): string {
  const t = req.t;
  if (!code) return t("bot.waybills.blocked.validation");
  const reason = code.startsWith("blocked.") ? code.slice("blocked.".length) : code;
  return BLOCKED_REASONS.has(reason)
    ? blockedReasonText(t, req.locale, req.actor, reason as BlockedReason | "waybill_active", params)
    : bulkCodeLabel(t, code);
}

interface HardBlock {
  text: string;
  buttons: OutButton[][];
}

/**
 * Тверда причина, з якої накладну зараз не створити (без кнопки підтвердження); null — можна підтверджувати.
 * external — накладна цього замовлення, зроблена поза застосунком (номери замасковано).
 */
function hardBlock(req: BotRequest, d: WaybillDryRun, external: ReturnType<typeof externalBlock>): HardBlock | null {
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
  if (!d.carrier.canCreate) return { text: blockedReasonText(t, req.locale, req.actor, "carrier_not_configured", { carrier: carrierLabel(t, d.carrier) }), buttons: back };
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
    return { text: codeReason(req, d.create.code, external?.params), buttons: d.create.code === "blocked.validation" ? fix : back };
  }
  if (VALIDATE_BEFORE_WAYBILL.includes(o.status)) {
    if (!can(req.actor, "orders.edit")) return { text: t("bot.waybills.block.needsCheck"), buttons: back };
    if (!d.revalidate.ready) return { text: codeReason(req, d.revalidate.code), buttons: back };
    if (d.revalidate.stillBlocking) return { text: t("bot.waybills.blocked.validation"), buttons: fix };
    if (d.carrierRejected) return { text: t("bot.waybills.block.carrierRejected"), buttons: fix };
    if (shopifyLinesPending(o)) return { text: blockedReasonText(t, req.locale, req.actor, "shopify_lines_pending"), buttons: back };
    if (isOrderFulfilledInShopify(o)) return { text: blockedReasonText(t, req.locale, req.actor, "fulfilled_in_shopify"), buttons: back };
    if (external) return { text: blockedReasonText(t, req.locale, req.actor, external.reason, external.params), buttons: back };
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
  const external = externalBlock(await externalWaybillCheck(req.ctx.db, o, await savedCabinet(req.ctx), req.ctx.now()));
  const blocked = hardBlock(req, d, external);
  if (blocked) return respond(req, card(head, [status, esc(blocked.text)]), blocked.buttons, note("w.new", "refused", orderTarget(o.id)));
  const lines = [
    status,
    kv(t("bot.waybills.carrier"), d.carrier ? carrierLabel(t, d.carrier) : "—"),
    VALIDATE_BEFORE_WAYBILL.includes(o.status) ? esc(t("bot.waybills.new.validateFirst")) : esc(t("bot.waybills.new.ready")),
    d.carrier?.mode === "test" ? esc(t("bot.waybills.testMode")) : null,
    esc(t("bot.waybills.new.confirmNote")),
  ];
  return confirmationReply(req, { action: WAYBILL_ACTION.create, payload: { orderId: o.id }, html: card(head, lines), journalAction: "w.new" });
}

// ---------------------------------------------------------------------------------------------------------------
// Масове створення
// ---------------------------------------------------------------------------------------------------------------

/** Номери готових замовлень перегляду: перші BULK_NUMBERS_SHOWN і «… і ще N» (без персональних даних). */
function readyNumbersText(req: BotRequest, preview: BulkPreview): string {
  const numbers = preview.readyOrders.map((o) => o.orderNumber);
  const shown = numbers.slice(0, BULK_NUMBERS_SHOWN).join(", ");
  const more = numbers.length > BULK_NUMBERS_SHOWN ? ` ${req.t("bot.waybills.all.more", { count: numbers.length - BULK_NUMBERS_SHOWN })}` : "";
  return `${shown}${more}`;
}

/** «Не ввійдуть: N» і причини (коди масових операцій людським текстом); null — заблокованих немає. */
function blockedBlockOf(req: BotRequest, preview: BulkPreview): string | null {
  const t = req.t;
  if (preview.counts.blocked === 0) return null;
  const reasons = preview.counts.blockedByReason.map((r) => `• ${esc(bulkCodeLabel(t, r.code))}: ${r.count}`);
  return [bold(t("bot.waybills.all.blocked", { count: preview.counts.blocked })), ...reasons].join("\n");
}

/**
 * «🔍 Перевірити оплачені (N)»: оплачені замовлення, заблоковані в перегляді накладних статусом (ще не перевірені), — як
 * підказка «Масова перевірка цих замовлень» сторінки /bulk/waybills.create етапу 7. Лише з дозволами виду
 * orders.revalidate (orders.bulk + orders.edit). Перелік заблокованих у перегляді обмежено — тоді «N+».
 */
function checkPaidButton(req: BotRequest, preview: BulkPreview): OutButton | null {
  if (missingKindPermissions(req.actor, "orders.revalidate").length > 0) return null;
  const paid = preview.blocked.filter((b) => b.code === "blocked.status" && b.status === "paid").length;
  if (paid === 0) return null;
  const partial = preview.blocked.length < preview.counts.blocked;
  return button(req.t("bot.waybills.btn.checkPaid", { count: partial ? `${paid}+` : paid }), route(V.createAll, CHECK_PAID_ARG));
}

async function createAll(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  if (args.length === 1 && args[0] === CHECK_PAID_ARG) return checkPaid(req);
  if (args.length > 0) return staleReply(req, "w.all");
  const t = req.t;
  const preview = await previewBulkOperation(req.ctx, { kind: "waybills.create", filter: {} });
  const blockedBlock = blockedBlockOf(req, preview);
  const checkPaidBtn = checkPaidButton(req, preview);
  const checkPaidRows = checkPaidBtn ? [[checkPaidBtn]] : [];
  if (!preview.operationId || !preview.idsSha256 || preview.version === null) {
    // Інтеграція ведучого (огляд F4): перевізник не створює накладних у цьому середовищі (тестовий сервер без
    // NOVA_POST_SHIPMENTS_ENABLED) — причина саме в цьому, а не в неперевірених оплачених; пояснення — як на екрані розділу.
    const adapter = req.ctx.carriers.getDefault();
    const carrierBlocked = preview.counts.blockedByReason.some((r) => r.code === "blocked.carrier_not_configured");
    const hint =
      carrierBlocked && adapter
        ? blockedReasonText(t, req.locale, req.actor, "carrier_not_configured", { carrier: carrierLabel(t, adapter) })
        : t(checkPaidBtn ? "bot.waybills.all.checkPaidHint" : "bot.waybills.all.noneHint");
    return respond(
      req,
      card(t("bot.waybills.all.title"), [esc(t("bot.waybills.all.none")), esc(hint), blockedBlock]),
      [...checkPaidRows, [button(t("bot.waybills.btn.waiting"), encodeRoute(NS.orders, VERBS.orders.waiting))], [backButton(t, homeRoute()), menuButton(t)]],
      note("w.all", "refused"),
    );
  }
  const adapter = req.ctx.carriers.getDefault();
  const lines = [
    kv(t("bot.waybills.all.ready"), preview.itemCount),
    esc(readyNumbersText(req, preview)),
    blockedBlock,
    checkPaidBtn ? esc(t("bot.waybills.all.checkPaidHint")) : null,
    preview.counts.overflow > 0 ? esc(t("bot.waybills.all.overflow", { count: preview.counts.overflow })) : null,
    adapter?.mode === "test" ? esc(t("bot.waybills.testMode")) : null,
    esc(t("bot.waybills.all.confirmNote")),
  ];
  return confirmationReply(req, {
    action: WAYBILL_ACTION.bulkCreate,
    payload: { operationId: preview.operationId, idsSha256: preview.idsSha256, version: preview.version },
    html: card(t("bot.waybills.all.confirmTitle", { count: preview.itemCount }), lines),
    journalAction: "w.all",
    ...(checkPaidRows.length > 0 ? { extraButtons: checkPaidRows } : {}),
  });
}

/**
 * w:all:chk — масова перевірка ОПЛАЧЕНИХ замовлень (той самий перегляд, що /bulk/orders.revalidate?status=paid етапу 7:
 * previewBulkOperation перевіряє дозволи виду orders.bulk + orders.edit) → одне підтвердження bulk.revalidate. Без
 * натискання «Підтвердити» нічого не змінюється.
 */
async function checkPaid(req: BotRequest): Promise<BotReply> {
  const t = req.t;
  const preview = await previewBulkOperation(req.ctx, { kind: "orders.revalidate", filter: PAID_FILTER });
  if (!preview.operationId || !preview.idsSha256 || preview.version === null) {
    return respond(
      req,
      card(t("bot.waybills.checkPaid.title"), [esc(t("bot.waybills.checkPaid.none")), blockedBlockOf(req, preview)]),
      [[backButton(t, route(V.createAll)), menuButton(t)]],
      note("w.all.chk", "refused"),
    );
  }
  const f = preview.forecast;
  const lines = [
    kv(t("bot.waybills.checkPaid.ready"), preview.itemCount),
    esc(readyNumbersText(req, preview)),
    f ? esc(t("bot.waybills.checkPaid.forecast", { autoFix: f.autoFix, stillBlocking: f.stillBlocking })) : null,
    blockedBlockOf(req, preview),
    preview.counts.overflow > 0 ? esc(t("bot.waybills.all.overflow", { count: preview.counts.overflow })) : null,
    esc(t("bot.waybills.checkPaid.confirmNote")),
  ];
  return confirmationReply(req, {
    action: ORDER_ACTION.bulkRevalidate,
    payload: { operationId: preview.operationId, idsSha256: preview.idsSha256, version: preview.version },
    html: card(t("bot.waybills.checkPaid.confirmTitle", { count: preview.itemCount }), lines),
    journalAction: "w.all.chk",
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
  // Скасування для запакованого замовлення: воно лишається «Запаковано» без накладної — не «Очікує перевірки» (C4).
  const warning = kind === "cancel" && orderStatus === "packed" ? "bot.waybills.cancel.warningPacked" : `bot.waybills.${kind}.warning`;
  return confirmationReply(req, {
    action: kind === "reissue" ? WAYBILL_ACTION.reissue : WAYBILL_ACTION.cancel,
    payload: { shipmentId: shipment.id },
    html: card(t(`bot.waybills.${kind}.title`, { number, order: orderNumber }), [esc(t(warning))]),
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
  const t = req.t;
  const html = trackingHtml(t, req.locale, req.policy.personalData, view);
  const buttons = trackingButtons(t, req.actor, view);
  const journal = note("w.trk", "ok", view.shipment ? shipmentTarget(view.shipment.id) : orderTarget(resolved));
  // Подробиці перевізника (повний номер, вільний текст, місце подій) — НОВЕ повідомлення з protect і «Приховати» (B2).
  if (trackingShowsDetails(req.policy.personalData, view)) return { actions: [protectedTrackingMessage(t, html, buttons)], journal };
  return respond(req, html, buttons, journal);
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

/**
 * Перегляд документів черги пакування (w:inv / w:lbl без номера частини): той самий план, що надсилання
 * (planQueueDocuments — лише читання), кількість замовлень і частин, попередження про персональні дані й кнопка
 * «📤 Надіслати (N частин)» → w:inv:0 / w:lbl:0. Порожня черга — коротке пояснення без кнопки надсилання.
 */
async function queueDocumentsPreview(req: BotRequest, which: QueueDocuments, action: string): Promise<BotReply> {
  const t = req.t;
  const { plan, parts, partSize } = await planQueueDocuments(req.ctx, which);
  const title = t(which === "invoices" ? "bot.docs.bulk.invoicesTitle" : "bot.docs.bulk.labelsTitle");
  const nav = [backButton(t, homeRoute()), menuButton(t)];
  const notInQueue = plan.blocked > 0 ? kv(t("bot.docs.bulk.notInQueue"), plan.blocked) : null;
  if (parts.length === 0) return respond(req, card(title, [esc(t("bot.docs.bulk.none")), notInQueue]), [nav], note(action, "refused"));
  const lines = [
    kv(t("bot.docs.bulk.orders"), plan.ready),
    kv(t("bot.docs.bulk.partsTotal"), t("bot.docs.bulk.partsTotalValue", { parts: parts.length, size: partSize })),
    notInQueue,
    plan.overflow > 0 ? esc(t("bot.docs.bulk.overflow", { count: plan.overflow })) : null,
    parts.length > DOCUMENT_PARTS_PER_RUN ? esc(t("bot.docs.bulk.perRun", { count: DOCUMENT_PARTS_PER_RUN })) : null,
    esc(t("bot.docs.bulk.previewNote")),
  ];
  const send = button(t("bot.docs.bulk.send", { count: parts.length }), route(which === "invoices" ? V.allInvoices : V.allLabels, 0));
  return respond(req, card(title, lines), [[send], nav], note(action));
}

async function queueDocuments(req: BotRequest, args: readonly string[], which: QueueDocuments): Promise<BotReply> {
  const action = which === "invoices" ? "w.inv" : "w.lbl";
  if (args.length > 1 || (args.length === 1 && !/^\d{1,4}$/.test(args[0]!))) return staleReply(req, action);
  const off = documentsOff(req, null, [[backButton(req.t, homeRoute())]], action);
  if (off) return off;
  // Без номера частини — лише перегляд: документи з персональними даними — ЛИШЕ на явний запит кнопкою (§5.6, B1 / C2).
  if (args.length === 0) return queueDocumentsPreview(req, which, action);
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
