/**
 * Етап 8 (S8-2A): дії бота розділів «Замовлення» й «Накладні» (docs/stage8-design.md §5.4, §8.1, §8.2).
 *
 * Кожна зміна даних — ЛИШЕ після підтвердження людиною (messenger_confirmations: id у кнопці, прив'язка до чату,
 * актора, дії й SHA-256 payload, строк 10 хв, CAS pending → executing): ядро перед виконанням знову визначає актора з
 * поточними правами й перевіряє ActionDefinition.permissions, а наявні сервіси ще раз викликають requirePermission.
 * Жодної власної бізнес-логіки — лише виклик сервісу й людський текст результату (без персональних даних, крім
 * номера накладної за політикою telegram.personalData):
 * - order.validate → validateOrderById(…, "manual");
 * - order.update_field → updateOrderData(…, { expectedVersion, shipping | contactPhone }) (історія order_changes,
 *   повторна перевірка, синхронізація з Shopify — у сервісі; застаріла версія → ConflictError);
 * - order.resync → requestShopifyResync;
 * - waybill.create (фоном) → validateOrderById (статус paid / needs_correction) + createWaybill(…, { source: "manual" })
 *   (ідемпотентний: повторне підтвердження нового підтвердження → already_exists; один повтор після автовиправлень —
 *   як у масовій операції);
 * - bulk.waybills → confirmBulkOperation(…, { expectedKind: "waybills.create" }) (ціль журналу — bulk_operation: за нею
 *   сповіщення надсилає підсумок по завершенні);
 * - bulk.revalidate → confirmBulkOperation(…, { expectedKind: "orders.revalidate" }) — масова перевірка оплачених перед
 *   накладними (w:all → «🔍 Перевірити оплачені»; фінальний огляд, C1); ціль журналу — так само bulk_operation;
 * - waybill.reissue / waybill.cancel (фоном) → reissueWaybill(…, { trigger: "telegram" }) / cancelWaybillDetailed(…,
 *   { purpose: "correction" }) (запаковане замовлення лишається «Запаковано» — текст про «Розпакувати» в застосунку);
 * - tracking.refresh (без підтвердження, фоном) → refreshShipmentTracking: читання статусу перевізника, як кнопка
 *   «Оновити» на сторінці замовлення (наслідки — ті самі, що в автоматичного опитування). Подробиці перевізника при
 *   on_request — окремим повідомленням із protect і «Приховати» (фінальний огляд, B2).
 */
import { z } from "zod";
import { can, type Actor } from "~/domain/permissions";
import type { OrderStatus } from "~/domain/order-status";
import { ConflictError } from "~/lib/errors";
import { confirmBulkOperation } from "~/modules/bulk-operations/operations.server";
import { getBulkOperationStatus } from "~/modules/bulk-operations/status.server";
import { updateOrderData, validateOrderById, type OrderDataPatch } from "~/modules/orders/workflow.server";
import { availableDocumentKinds } from "~/modules/shipments/documents.server";
import { reissueWaybill, type ReissueResult } from "~/modules/shipments/reissue.server";
import { cancelWaybillDetailed, createWaybill, type CreateWaybillResult } from "~/modules/shipments/waybill.server";
import { requestShopifyResync } from "~/modules/shopify-sync/pending-lines.server";
import { refreshShipmentTracking } from "~/modules/tracking/tracking.server";
import type { ShipmentRow } from "~/modules/orders/repository.server";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { button, card, esc, kv } from "../render";
import type { ActionDefinition, ActionRequest, ActionResult, OutButton } from "../types";
import { ORDER_ACTION, WAYBILL_ACTION } from "./names";
import {
  blockedReasonText,
  cardButton,
  orderTarget,
  protectedTrackingMessage,
  serviceErrorText,
  shipmentTarget,
  trackingButtons,
  trackingHtml,
  trackingShowsDetails,
  withServiceErrors,
} from "./present";
import { loadOrderState, loadShipmentWithOrder, loadTrackingView } from "./queries.server";
import { CLEARABLE_FIELDS, EDIT_FIELD_MAX, EDIT_FIELDS, docArgOfKind, statusLabel, waybillNumberText, type EditField } from "./view";

const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  .transform((v) => v.toLowerCase());
const orderPayload = z.object({ orderId: uuid }).strict();
const shipmentPayload = z.object({ shipmentId: uuid }).strict();
const updatePayload = z
  .object({
    orderId: uuid,
    field: z.enum(EDIT_FIELDS),
    value: z.string().max(Math.max(...Object.values(EDIT_FIELD_MAX))),
    expectedVersion: z.number().int().positive(),
  })
  .strict()
  .refine((p) => Array.from(p.value).length <= EDIT_FIELD_MAX[p.field], { message: "too long" })
  // Порожнє значення (очистити) — лише для поля, яке можна очистити (квартира / офіс).
  .refine((p) => p.value.trim() !== "" || CLEARABLE_FIELDS.has(p.field), { message: "empty" });
const bulkPayload = z
  .object({
    operationId: uuid,
    idsSha256: z.string().regex(/^[0-9a-f]{64}$/),
    version: z.number().int().positive(),
  })
  .strict();

type OrderPayload = z.infer<typeof orderPayload>;
type ShipmentPayload = z.infer<typeof shipmentPayload>;
type UpdatePayload = z.infer<typeof updatePayload>;
type BulkPayload = z.infer<typeof bulkPayload>;

/** Дія з типізованим payload → запис реєстру (parse — єдиний вхід payload, zod усередині). */
export function erased<P extends Record<string, unknown>>(def: ActionDefinition<P>): ActionDefinition {
  return def as unknown as ActionDefinition;
}

function title(t: ActionRequest<unknown>["t"], key: string, number: string): string {
  return t(key, { number });
}

// ---------------------------------------------------------------------------------------------------------------
// Замовлення
// ---------------------------------------------------------------------------------------------------------------

/** Застосувати перевірку даних (o:chk → «Застосувати перевірку» → підтвердження). */
export const VALIDATE_ACTION: ActionDefinition<OrderPayload> = {
  name: ORDER_ACTION.validate,
  permissions: ["orders.view", "orders.edit"],
  async: false,
  parse: (p) => orderPayload.parse(p),
  execute: async (req) =>
    withServiceErrors(
      req.t,
      async () => {
        const t = req.t;
        const { orderId } = req.payload;
        const s = await validateOrderById(req.ctx, orderId, "manual");
        const { order } = await loadOrderState(req.ctx, orderId);
        const buttons: OutButton[][] = [];
        if (s.status === "awaiting_review" && can(req.actor, "waybills.create")) {
          buttons.push([{ text: t("bot.orders.btn.createWaybill"), callback: encodeRoute(NS.waybills, VERBS.waybills.createOne, orderId) }]);
        }
        buttons.push([cardButton(t, orderId)]);
        return {
          html: card(title(t, "bot.orders.check.appliedTitle", order.orderNumber), [
            kv(t("bot.orders.card.status"), statusLabel(t, s.status)),
            kv(t("bot.orders.check.fixesApplied"), s.autoFixes.length),
            kv(t("bot.orders.check.problemsLeft"), t("bot.orders.check.problemsValue", { issues: s.issueCount, errors: s.errorCount })),
            s.blocking ? esc(t("bot.orders.check.stillBlocking")) : null,
          ]),
          buttons,
          outcome: "ok",
          code: "validated",
          ...orderTarget(orderId),
        };
      },
      { buttons: [[cardButton(req.t, req.payload.orderId)]], ...orderTarget(req.payload.orderId) },
    ),
};

/** Текст стану синхронізації з Shopify після ручної зміни (ShopifySyncResult сервісу). */
function syncText(t: ActionRequest<unknown>["t"], sync: Awaited<ReturnType<typeof updateOrderData>>["sync"]): string | null {
  if (!sync) return null;
  if (sync.status === "skipped") return t(`bot.orders.sync.state.skipped.${sync.reason}`);
  return t(`bot.orders.sync.state.${sync.status}`);
}

function patchFor(field: EditField, value: string, expectedVersion: number): OrderDataPatch {
  if (field === "contactPhone") return { expectedVersion, contactPhone: value };
  return { expectedVersion, shipping: { [field]: value } };
}

/** Зміна одного поля адреси / телефону (o:edf → значення текстом → «було → стане» → підтвердження). */
export const UPDATE_FIELD_ACTION: ActionDefinition<UpdatePayload> = {
  name: ORDER_ACTION.updateField,
  permissions: ["orders.view", "orders.edit"],
  async: false,
  parse: (p) => updatePayload.parse(p),
  execute: async (req) => {
    const t = req.t;
    const { orderId, field, value, expectedVersion } = req.payload;
    const back = { buttons: [[cardButton(t, orderId)]], ...orderTarget(orderId) };
    try {
      const r = await updateOrderData(req.ctx, orderId, patchFor(field, value, expectedVersion));
      const fieldName = t(`bot.orders.fieldName.${field}`);
      if (r.changedFields.length === 0) {
        return { html: esc(t("bot.orders.edit.unchanged")), outcome: "ok", code: "unchanged", ...back };
      }
      const v = r.validation;
      const sync = syncText(t, r.sync);
      const lines = [
        esc(t("bot.orders.edit.saved", { field: fieldName })),
        v ? kv(t("bot.orders.card.status"), statusLabel(t, v.status)) : null,
        v ? kv(t("bot.orders.check.problemsLeft"), t("bot.orders.check.problemsValue", { issues: v.issueCount, errors: v.errorCount })) : null,
        sync ? esc(sync) : null,
      ];
      return {
        html: card(t("bot.orders.edit.savedTitle", { field: fieldName }), lines),
        outcome: "ok",
        code: "updated",
        ...back,
      };
    } catch (e) {
      if (e instanceof ConflictError) return { html: esc(t("bot.orders.edit.conflict")), outcome: "refused", code: "conflict", ...back };
      const known = serviceErrorText(e, t);
      if (known) return { html: esc(known.text), outcome: "refused", code: known.code, ...back };
      throw e;
    }
  },
};

/** «Синхронізувати з Shopify» → повторне читання замовлення з Shopify (лише читання Shopify). */
export const RESYNC_ACTION: ActionDefinition<OrderPayload> = {
  name: ORDER_ACTION.resync,
  permissions: ["orders.view", "orders.edit"],
  async: false,
  parse: (p) => orderPayload.parse(p),
  execute: async (req) => {
    const t = req.t;
    const { orderId } = req.payload;
    const result = await requestShopifyResync(req.ctx, orderId);
    return {
      html: esc(t(`bot.orders.sync.result.${result}`)),
      buttons: [[cardButton(t, orderId)]],
      outcome: result === "queued" ? "ok" : "refused",
      code: result,
      ...orderTarget(orderId),
    };
  },
};

// ---------------------------------------------------------------------------------------------------------------
// Накладні
// ---------------------------------------------------------------------------------------------------------------

/** Кнопки після створеної / наявної накладної: етикетка й інвойс (лише on_request — документи з персональними даними), картка. */
function waybillButtons(req: ActionRequest<unknown>, orderId: string, shipment: ShipmentRow): OutButton[][] {
  const t = req.t;
  const docs: OutButton[] = [];
  if (req.policy.personalData === "on_request") {
    if (availableDocumentKinds(req.ctx, shipment).includes("label")) {
      docs.push({ text: t("bot.waybills.btn.label"), callback: encodeRoute(NS.waybills, VERBS.waybills.sendDocument, orderId, docArgOfKind("label")) });
    }
    docs.push({ text: t("bot.waybills.btn.invoice"), callback: encodeRoute(NS.waybills, VERBS.waybills.sendDocument, orderId, "own_invoice") });
  }
  return [...(docs.length > 0 ? [docs] : []), [cardButton(t, orderId)]];
}

/** Результат createWaybill → людський текст (усі види CreateWaybillResult). */
export function waybillResult(req: ActionRequest<unknown>, order: { id: string; orderNumber: string }, r: CreateWaybillResult): ActionResult {
  const t = req.t;
  const head = t("bot.waybills.new.title", { number: order.orderNumber });
  const back = [[cardButton(t, order.id)]];
  switch (r.kind) {
    case "created":
    case "already_exists":
    case "recovered":
      return {
        html: card(head, [esc(t(`bot.waybills.result.${r.kind}`, { number: waybillNumberText(req.policy.personalData, r.shipment.waybillNumber) }))]),
        buttons: waybillButtons(req, order.id, r.shipment),
        outcome: "ok",
        code: r.kind,
        ...shipmentTarget(r.shipment.id),
      };
    case "blocked":
      return {
        html: card(head, [esc(blockedReasonText(t, req.locale, req.actor, r.reason, r.params))]),
        buttons: back,
        outcome: "refused",
        code: `blocked.${r.reason}`,
        ...orderTarget(order.id),
      };
    case "rejected":
      return { html: card(head, [esc(t("bot.waybills.result.rejected"))]), buttons: back, outcome: "refused", code: "rejected", ...shipmentTarget(r.shipment.id) };
    case "not_created":
      return {
        html: card(head, [esc(t("bot.waybills.result.not_created"))]),
        buttons: back,
        outcome: "error",
        code: "not_created",
        ...(r.shipment ? shipmentTarget(r.shipment.id) : orderTarget(order.id)),
      };
    case "unknown":
      return { html: card(head, [esc(t("bot.waybills.result.unknown"))]), buttons: back, outcome: "error", code: "unknown", ...shipmentTarget(r.shipment.id) };
    default: {
      const unexpected: never = r;
      throw new Error(`unexpected waybill result ${String((unexpected as { kind?: unknown }).kind)}`);
    }
  }
}

/** Статуси, з яких перед накладною потрібна перевірка даних (createWaybill приймає лише «Очікує перевірки»). */
export const VALIDATE_BEFORE_WAYBILL: readonly OrderStatus[] = ["paid", "needs_correction"];

/** Одна накладна (w:new → сухий прогін → підтвердження) — фоном (виклик перевізника). */
export const CREATE_WAYBILL_ACTION: ActionDefinition<OrderPayload> = {
  name: WAYBILL_ACTION.create,
  permissions: ["orders.view", "waybills.create"],
  async: true,
  parse: (p) => orderPayload.parse(p),
  execute: async (req) =>
    withServiceErrors(
      req.t,
      async () => {
        const t = req.t;
        const { orderId } = req.payload;
        const { order } = await loadOrderState(req.ctx, orderId);
        if (VALIDATE_BEFORE_WAYBILL.includes(order.status)) {
          const v = await validateOrderById(req.ctx, orderId, "manual");
          if (v.blocking) {
            return {
              html: card(t("bot.waybills.new.title", { number: order.orderNumber }), [
                // Блокує без помилок даних — відкрита відмова перевізника (validateOrderInTx): потрібне виправлення даних.
                esc(v.errorCount > 0 ? t("bot.waybills.result.validationBlocked", { errors: v.errorCount }) : t("bot.waybills.block.carrierRejected")),
              ]),
              buttons: [[cardButton(t, orderId)]],
              outcome: "refused",
              code: "blocked.validation",
              ...orderTarget(orderId),
            };
          }
        }
        let r = await createWaybill(req.ctx, orderId, { source: "manual" });
        // createWaybill щойно застосував однозначні автовиправлення й блокуючих проблем немає — один повтор (як масова дія).
        if (r.kind === "blocked" && r.reason === "validation" && r.params?.revalidated === 1) r = await createWaybill(req.ctx, orderId, { source: "manual" });
        return waybillResult(req, order, r);
      },
      { buttons: [[cardButton(req.t, req.payload.orderId)]], ...orderTarget(req.payload.orderId) },
    ),
};

/** Масове створення (w:all → перегляд → одне підтвердження) — ставить операцію в чергу. */
export const BULK_WAYBILLS_ACTION: ActionDefinition<BulkPayload> = {
  name: WAYBILL_ACTION.bulkCreate,
  permissions: ["orders.view", "orders.bulk", "waybills.create"],
  async: false,
  parse: (p) => bulkPayload.parse(p),
  execute: async (req) => {
    const t = req.t;
    const r = await confirmBulkOperation(req.ctx, { ...req.payload, expectedKind: "waybills.create" });
    const menu: OutButton[][] = [[{ text: t("bot.waybills.title"), callback: encodeRoute(NS.waybills, VERBS.entry) }]];
    if (!r.ok) {
      return {
        html: card(t("bot.waybills.all.title"), [esc(t(`bot.waybills.all.refused.${r.reason}`))]),
        buttons: menu,
        outcome: r.reason === "forbidden" ? "forbidden" : "refused",
        code: `bulk.${r.reason}`,
      };
    }
    const view = await getBulkOperationStatus(req.ctx, { operationId: r.operationId });
    return {
      html: card(t("bot.waybills.all.title"), [
        esc(t("bot.waybills.all.queued", { count: view?.itemCount ?? 0 })),
        esc(t("bot.waybills.all.queuedHint")),
      ]),
      buttons: [[{ text: t("bot.waybills.bulk.open"), callback: encodeRoute(NS.waybills, VERBS.waybills.bulkStatus, r.operationId) }], ...menu],
      outcome: "ok",
      code: "queued",
      targetType: "bulk_operation",
      targetId: r.operationId,
    };
  },
};

/** Відмови підтвердження масової перевірки зі своїм текстом (решта — ті самі тексти, що в масового створення). */
const REVALIDATE_REFUSAL_KEYS: ReadonlySet<string> = new Set(["forbidden", "busy"]);

/** «🚚 Створити всі доступні» (w:all) — лише за дозволами масового створення накладних. */
function createAllButtons(t: ActionRequest<unknown>["t"], actor: Actor): OutButton[][] {
  return can(actor, "orders.bulk") && can(actor, "waybills.create")
    ? [[button(t("bot.waybills.btn.createAll"), encodeRoute(NS.waybills, VERBS.waybills.createAll))]]
    : [];
}

/**
 * Масова перевірка оплачених замовлень (w:all → «🔍 Перевірити оплачені» → w:all:chk — перегляд orders.revalidate →
 * одне підтвердження) — ставить операцію в чергу, як сторінка /bulk/orders.revalidate етапу 7. Ціль журналу —
 * bulk_operation: за нею «насос» демо обробляє операцію, а сповіщення надсилає підсумок. Далі — «Створити всі доступні».
 */
export const BULK_REVALIDATE_ACTION: ActionDefinition<BulkPayload> = {
  name: ORDER_ACTION.bulkRevalidate,
  permissions: ["orders.view", "orders.bulk", "orders.edit"],
  async: false,
  parse: (p) => bulkPayload.parse(p),
  execute: async (req) => {
    const t = req.t;
    const r = await confirmBulkOperation(req.ctx, { ...req.payload, expectedKind: "orders.revalidate" });
    const menu: OutButton[][] = [[{ text: t("bot.waybills.title"), callback: encodeRoute(NS.waybills, VERBS.entry) }]];
    if (!r.ok) {
      const key = REVALIDATE_REFUSAL_KEYS.has(r.reason) ? `bot.waybills.checkPaid.refused.${r.reason}` : `bot.waybills.all.refused.${r.reason}`;
      return {
        html: card(t("bot.waybills.checkPaid.title"), [esc(t(key))]),
        buttons: menu,
        outcome: r.reason === "forbidden" ? "forbidden" : "refused",
        code: `bulk.${r.reason}`,
      };
    }
    const view = await getBulkOperationStatus(req.ctx, { operationId: r.operationId });
    return {
      html: card(t("bot.waybills.checkPaid.title"), [
        esc(t("bot.waybills.checkPaid.queued", { count: view?.itemCount ?? 0 })),
        esc(t("bot.waybills.checkPaid.queuedHint")),
      ]),
      buttons: [
        [{ text: t("bot.waybills.bulk.open"), callback: encodeRoute(NS.waybills, VERBS.waybills.bulkStatus, r.operationId) }],
        ...createAllButtons(t, req.actor),
        ...menu,
      ],
      outcome: "ok",
      code: "queued",
      targetType: "bulk_operation",
      targetId: r.operationId,
    };
  },
};

/** Причина, з якої нову накладну не створено під час переоформлення (ReissueBlockedNext / not_started). */
function reissueNextText(req: ActionRequest<unknown>, next: Extract<ReissueResult, { kind: "cancelled_only" }>["next"]): string {
  const t = req.t;
  switch (next.kind) {
    case "blocked":
      return blockedReasonText(t, req.locale, req.actor, next.reason, next.params);
    case "rejected":
      return t("bot.waybills.result.rejected");
    case "not_created":
      return t("bot.waybills.result.not_created");
    case "unknown":
      return t("bot.waybills.result.unknown");
    case "error":
      return t("bot.waybills.reissue.nextError");
    default: {
      const unexpected: never = next;
      throw new Error(`unexpected reissue next ${String((unexpected as { kind?: unknown }).kind)}`);
    }
  }
}

/** Переоформлення (w:rei → попередження → підтвердження) — фоном. */
export const REISSUE_ACTION: ActionDefinition<ShipmentPayload> = {
  name: WAYBILL_ACTION.reissue,
  permissions: ["orders.view", "waybills.manage", "waybills.create"],
  async: true,
  parse: (p) => shipmentPayload.parse(p),
  execute: async (req) => {
    const t = req.t;
    const found = await loadShipmentWithOrder(req.ctx, req.payload.shipmentId);
    if (!found) return { html: esc(t("bot.core.notFound")), outcome: "not_found", code: "not_found" };
    const { shipment, orderNumber } = found;
    const orderId = shipment.orderId;
    const head = t("bot.waybills.reissue.resultTitle", { number: orderNumber });
    const back = { buttons: [[cardButton(t, orderId)]], ...shipmentTarget(shipment.id) };
    return withServiceErrors(
      t,
      async () => {
        // Аудит переоформлення — з позначкою каналу (не «order_page»; фінальний огляд, C8).
        const r = await reissueWaybill(req.ctx, shipment.id, { trigger: "telegram" });
        switch (r.kind) {
          case "reissued":
            return {
              html: card(head, [
                esc(t(r.recovered ? "bot.waybills.reissue.recovered" : "bot.waybills.reissue.done", { number: waybillNumberText(req.policy.personalData, r.created.waybillNumber) })),
              ]),
              buttons: waybillButtons(req, orderId, r.created),
              outcome: "ok",
              code: "reissued",
              ...shipmentTarget(r.created.id),
            };
          case "cancelled_only":
            return {
              html: card(head, [
                esc(t("bot.waybills.reissue.cancelledOnly")),
                esc(reissueNextText(req, r.next)),
                kv(t("bot.orders.card.status"), statusLabel(t, r.orderStatus)),
              ]),
              outcome: "refused",
              code: "cancelled_only",
              ...back,
            };
          case "not_started":
            return {
              html: card(head, [esc(t("bot.waybills.reissue.notStarted")), esc(blockedReasonText(t, req.locale, req.actor, r.reason, r.params))]),
              outcome: "refused",
              code: `not_started.${r.reason}`,
              ...back,
            };
          case "concurrent":
            return { html: card(head, [esc(t("bot.waybills.reissue.concurrent"))]), outcome: "refused", code: "concurrent", ...back };
          default: {
            const unexpected: never = r;
            throw new Error(`unexpected reissue result ${String((unexpected as { kind?: unknown }).kind)}`);
          }
        }
      },
      back,
    );
  },
};

/** Скасування накладної (w:cnl → попередження → підтвердження) — фоном. */
export const CANCEL_ACTION: ActionDefinition<ShipmentPayload> = {
  name: WAYBILL_ACTION.cancel,
  permissions: ["orders.view", "waybills.manage"],
  async: true,
  parse: (p) => shipmentPayload.parse(p),
  execute: async (req) => {
    const t = req.t;
    const found = await loadShipmentWithOrder(req.ctx, req.payload.shipmentId);
    if (!found) return { html: esc(t("bot.core.notFound")), outcome: "not_found", code: "not_found" };
    const { shipment, orderNumber } = found;
    const orderId = shipment.orderId;
    const head = t("bot.waybills.cancel.resultTitle", { number: orderNumber });
    const back = { buttons: [[cardButton(t, orderId)]], ...shipmentTarget(shipment.id) };
    return withServiceErrors(
      t,
      async () => {
        const r = await cancelWaybillDetailed(req.ctx, shipment.id, { purpose: "correction" });
        if (!r.transitioned) return { html: card(head, [esc(t("bot.waybills.cancel.already"))]), outcome: "ok", code: "already_cancelled", ...back };
        const { order } = await loadOrderState(req.ctx, orderId);
        // Запаковане замовлення лишається «Запаковано» без накладної (сервіс повертає до «Очікує перевірки» лише
        // waybill_created / awaiting_picking): виправлення й нова накладна — після «Розпакувати» (як сторінка замовлення).
        const packed = order.status === "packed";
        return {
          html: card(head, [
            esc(t("bot.waybills.cancel.done")),
            kv(t("bot.orders.card.status"), statusLabel(t, order.status)),
            packed ? esc(t("bot.waybills.cancel.packedResult")) : null,
            r.shopifyResync === "queued" ? esc(t("bot.waybills.cancel.shopifyResync")) : null,
          ]),
          outcome: "ok",
          code: "cancelled",
          ...back,
        };
      },
      back,
    );
  },
};

/** «Оновити» відстеження (w:trf) — відкладене читання статусу перевізника (без кнопки підтвердження). */
export const TRACKING_REFRESH_ACTION: ActionDefinition<ShipmentPayload> = {
  name: WAYBILL_ACTION.trackingRefresh,
  permissions: ["orders.view", "waybills.create"],
  async: true,
  confirm: false,
  parse: (p) => shipmentPayload.parse(p),
  execute: async (req) => {
    const t = req.t;
    const found = await loadShipmentWithOrder(req.ctx, req.payload.shipmentId);
    if (!found) return { html: esc(t("bot.core.notFound")), outcome: "not_found", code: "not_found" };
    const orderId = found.shipment.orderId;
    try {
      const summary = await refreshShipmentTracking(req.ctx, found.shipment.id);
      const view = await loadTrackingView(req.ctx, orderId);
      const mode = req.policy.personalData;
      const buttons = trackingButtons(t, req.actor, view);
      if (trackingShowsDetails(mode, view)) {
        // Подробиці перевізника (повний номер, місце подій) — НОВИМ повідомленням із protect; повідомлення про хід —
        // лише короткий підсумок (редагування protect не несе).
        return {
          html: esc(summary.notFound > 0 ? t("tracking.result.notFound") : t("bot.tracking.refreshedBelow", { updated: summary.updated })),
          buttons: [[cardButton(t, orderId)]],
          outcome: "ok",
          code: "refreshed",
          ...shipmentTarget(found.shipment.id),
          extra: [protectedTrackingMessage(t, trackingHtml(t, req.locale, mode, view), buttons)],
        };
      }
      return {
        html: trackingHtml(t, req.locale, mode, view, t(summary.notFound > 0 ? "tracking.result.notFound" : "bot.tracking.refreshed", { updated: summary.updated })),
        buttons,
        outcome: "ok",
        code: "refreshed",
        ...shipmentTarget(found.shipment.id),
      };
    } catch (e) {
      const known = serviceErrorText(e, t);
      if (!known) throw e;
      return { html: esc(known.text), buttons: [[cardButton(t, orderId)]], outcome: "refused", code: known.code, ...shipmentTarget(found.shipment.id) };
    }
  },
};

export const ORDER_ACTIONS: readonly ActionDefinition[] = [
  erased(VALIDATE_ACTION),
  erased(UPDATE_FIELD_ACTION),
  erased(RESYNC_ACTION),
  erased(BULK_REVALIDATE_ACTION),
];
export const WAYBILL_ACTIONS: readonly ActionDefinition[] = [
  erased(CREATE_WAYBILL_ACTION),
  erased(BULK_WAYBILLS_ACTION),
  erased(REISSUE_ACTION),
  erased(CANCEL_ACTION),
  erased(TRACKING_REFRESH_ACTION),
];
