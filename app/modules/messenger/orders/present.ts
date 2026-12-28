/**
 * Етап 8 (S8-2A): спільні тексти екранів і дій розділів «Замовлення» й «Накладні» (docs/stage8-design.md §8.1, §8.2):
 * причини, з яких накладну не створено, відомі відмови сервісів (DomainError) — людським текстом без номерів накладних
 * і тексту перевізника, назва перевізника мовою прив'язки, вид відстеження (стан, події; вільний текст перевізника —
 * лише при personalData = on_request і лише НОВИМ повідомленням із protect і «Приховати» — фінальний огляд, B2).
 *
 * Без бази й мережі (лише типи даних із запитів).
 */
import { can, type Actor } from "~/domain/permissions";
import { hasKey, type TFunction } from "~/i18n";
import { localizeParams } from "~/i18n/localize";
import type { Locale } from "~/i18n/types";
import { documentStatusOf } from "~/integrations/carriers/document-status";
import { DomainError, NotFoundError } from "~/lib/errors";
import type { BlockedReason } from "~/modules/shipments/waybill.server";
import { encodeRoute, NS, VERBS } from "../callbacks";
import type { PersonalDataMode } from "../constants";
import { bold, card, code, esc, formatDateKyiv, hideButton, kv } from "../render";
import type { ActionResult, OutButton, OutMessage } from "../types";
import type { TrackingView } from "./queries.server";
import { shipmentStatusLabel, statusLabel, trackingStatusLabel, waybillNumberText } from "./view";

export const orderTarget = (id: string) => ({ targetType: "order" as const, targetId: id });
export const shipmentTarget = (id: string) => ({ targetType: "shipment" as const, targetId: id });

/** Кнопка «📦 Картка замовлення». */
export function cardButton(t: TFunction, orderId: string): OutButton {
  return { text: t("bot.orders.btn.card"), callback: encodeRoute(NS.orders, VERBS.orders.card, orderId) };
}

/**
 * Назва перевізника для тексту бота: переклад застосунку `waybills.carrierName.<код>` (як сторінка «Накладні»: тестовий
 * перевізник — мовою прив'язки), інакше — назва адаптера (Nova Post, Nova Global). Фінальний огляд, E13.
 */
export function carrierLabel(t: TFunction, carrier: { code: string; displayName: string }): string {
  const key = `waybills.carrierName.${carrier.code}`;
  return hasKey(key) ? t(key) : carrier.displayName;
}

/**
 * Причина, з якої createWaybill / перевірка не створює накладну (BlockedReason, а також waybill_active із сухого
 * прогону). carrier_not_configured: власнику — як увімкнути (NOVA_POST_SHIPMENTS_ENABLED), працівнику — звернутися до
 * власника.
 */
export function blockedReasonText(
  t: TFunction,
  locale: Locale,
  actor: Pick<Actor, "role">,
  reason: BlockedReason | "waybill_active",
  params: Record<string, string | number> = {},
): string {
  if (reason === "carrier_not_configured") {
    const carrier = String(params.carrier ?? "");
    return t(actor.role === "owner" ? "bot.waybills.blocked.carrier_not_configured_owner" : "bot.waybills.blocked.carrier_not_configured", { carrier });
  }
  if (reason === "shipper_incomplete") {
    const fields = localizeParams({ fields: String(params.fields ?? "") }, t, locale)?.fields;
    return t("bot.waybills.blocked.shipper_incomplete", { fields: String(fields ?? "") });
  }
  if (reason === "status") {
    return t("bot.waybills.blocked.status", { status: typeof params.status === "string" ? statusLabel(t, params.status) : "—" });
  }
  if (reason === "substitute_data") {
    const substitutes = localizeParams({ substitutes: String(params.substitutes ?? "") }, t, locale)?.substitutes;
    return t("bot.waybills.blocked.substitute_data", { substitutes: String(substitutes ?? "") });
  }
  return t(`bot.waybills.blocked.${reason}`, params);
}

/** Відомі відмови сервісів (DomainError) → ключ тексту бота (без номерів накладних і тексту перевізника). */
const SERVICE_ERROR_KEYS: Readonly<Record<string, string>> = {
  "error.conflict": "bot.orders.err.conflict",
  "order.notEditable": "bot.orders.err.notEditable",
  "order.notValidatable": "bot.orders.err.notValidatable",
  "waybill.inProgress": "bot.orders.err.waybillInProgress",
  "waybill.resolveFirst": "bot.orders.err.waybillResolveFirst",
  "waybill.notCancellable": "bot.waybills.err.notCancellable",
  "waybill.alreadyHandedOver": "bot.waybills.err.alreadyHandedOver",
  "waybill.cancelNotSupported": "bot.waybills.err.cancelNotSupported",
  "waybill.cancelRefused": "bot.waybills.err.cancelRefused",
  "waybill.cancelFailed": "bot.waybills.err.cancelFailed",
  "waybill.cancelledButHandedOver": "bot.waybills.err.cancelledButHandedOver",
  "waybill.reissueNotAllowed": "bot.waybills.err.reissueNotAllowed",
  "waybill.notActive": "bot.tracking.notActive",
  "tracking.notSupported": "bot.tracking.notSupported",
  "tracking.carrierUnavailable": "bot.tracking.unavailable",
  "document.notAvailable": "bot.docs.notAvailable",
};

/** Текст відомої відмови сервісу або null (тоді помилку описує ядро — describeError). */
export function serviceErrorText(e: unknown, t: TFunction): { text: string; code: string } | null {
  if (!(e instanceof DomainError) || e instanceof NotFoundError) return null;
  const key = SERVICE_ERROR_KEYS[e.code];
  if (!key) return null;
  const status = typeof e.params.status === "string" ? statusLabel(t, e.params.status) : "—";
  return { text: t(key, { status }), code: e.code };
}

/** Виконання дії: відома відмова сервісу → результат «відмовлено» з текстом бота; решта помилок — ядру. */
export async function withServiceErrors(
  t: TFunction,
  fn: () => Promise<ActionResult>,
  extra: Pick<ActionResult, "buttons" | "targetType" | "targetId"> = {},
): Promise<ActionResult> {
  try {
    return await fn();
  } catch (e) {
    const known = serviceErrorText(e, t);
    if (!known) throw e;
    return { html: esc(known.text), outcome: "refused", code: known.code, ...extra };
  }
}

/** Код виду документа/причини для тексту: ключ є — переклад, інакше код. */
export function textOrCode(t: TFunction, key: string, fallback: string): string {
  return hasKey(key) ? t(key) : fallback;
}

// ---------------------------------------------------------------------------------------------------------------
// Відстеження (w:trk, tracking.refresh)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Текст стану відстеження: накладна (номер — повністю лише при on_request), стан накладної, статус відстеження,
 * статус і події перевізника (вільний текст перевізника — місце, опис — лише при on_request), час останньої перевірки.
 */
export function trackingHtml(t: TFunction, locale: Locale, mode: PersonalDataMode, view: TrackingView, intro?: string): string {
  const s = view.shipment;
  const title = t("bot.tracking.title", { number: view.order.orderNumber });
  if (!s) return card(title, [intro ? esc(intro) : null, kv(t("bot.orders.card.status"), statusLabel(t, view.order.status)), esc(t("bot.tracking.none"))]);
  // Стан документа — наш текст за кодом (не вільний текст перевізника): показується в будь-якому режимі.
  const document = documentStatusOf(s.carrierStatusCode);
  const lines: Array<string | null> = [
    intro ? esc(intro) : null,
    kv(t("bot.orders.card.status"), statusLabel(t, view.order.status)),
    kv(t("bot.tracking.shipment"), `${shipmentStatusLabel(t, s.status)} · ${waybillNumberText(mode, s.waybillNumber)}`),
    kv(t("bot.tracking.status"), s.trackingStatus === null && s.lastTrackedAt ? t("tracking.status.notFound") : trackingStatusLabel(t, s.trackingStatus)),
    document
      ? kv(t("bot.tracking.carrierStatus"), t("tracking.document.value", { text: t(`tracking.document.${document}`) }))
      : mode === "on_request" && s.carrierStatusText
        ? kv(t("bot.tracking.carrierStatus"), s.carrierStatusText)
        : null,
    s.handedOverAt ? kv(t("bot.tracking.handedOver"), formatDateKyiv(s.handedOverAt, locale)) : null,
    s.deliveredAt ? kv(t("bot.tracking.delivered"), formatDateKyiv(s.deliveredAt, locale)) : null,
    kv(t("bot.tracking.lastCheck"), s.lastTrackedAt ? formatDateKyiv(s.lastTrackedAt, locale) : t("bot.tracking.never")),
  ];
  const events = view.events.map((e) => {
    const head = `• ${esc(formatDateKyiv(e.occurredAt, locale))} — ${esc(trackingStatusLabel(t, e.status))}${e.code ? ` ${code(e.code)}` : ""}`;
    if (mode !== "on_request") return head;
    const details = [e.description, e.location].filter((x): x is string => Boolean(x && x.trim())).map((x) => esc(x.trim()));
    return details.length > 0 ? `${head}\n   ${details.join(" · ")}` : head;
  });
  const eventBlock =
    events.length > 0
      ? [bold(t("bot.tracking.events")), ...events, mode === "on_request" ? null : esc(t("bot.tracking.eventsHidden"))].filter(Boolean).join("\n")
      : esc(t("bot.tracking.noEvents"));
  return `${card(title, lines)}\n\n${eventBlock}`;
}

/**
 * Чи показує вид відстеження подробиці, що можуть бути персональними даними (лише при on_request): повний номер
 * накладної, вільний текст перевізника («Статус перевізника»), місце й опис подій (напр. відділення одержувача).
 */
export function trackingShowsDetails(mode: PersonalDataMode, view: TrackingView): boolean {
  const s = view.shipment;
  if (mode !== "on_request" || !s) return false;
  const filled = (v: string | null | undefined) => Boolean(v && v.trim());
  return filled(s.waybillNumber) || filled(s.carrierStatusText) || view.events.some((e) => filled(e.location) || filled(e.description));
}

/**
 * Вид відстеження з подробицями (trackingShowsDetails) — НОВЕ повідомлення з protect (заборона пересилання й
 * збереження) і «🙈 Приховати», як дані доставки (§5.6): редагування наявного повідомлення protect не несе.
 */
export function protectedTrackingMessage(t: TFunction, html: string, buttons: OutButton[][]): OutMessage {
  return { kind: "message", html: `${html}\n\n${esc(t("bot.tracking.protectNote"))}`, buttons: [...buttons, [hideButton(t)]], protect: true };
}

/** Кнопки відстеження: «Оновити» (активна створена накладна, waybills.create), картка замовлення. */
export function trackingButtons(t: TFunction, actor: Actor, view: TrackingView): OutButton[][] {
  const rows: OutButton[][] = [];
  const s = view.shipment;
  if (s && s.status === "created" && s.waybillNumber && can(actor, "waybills.create")) {
    rows.push([{ text: t("bot.tracking.refresh"), callback: encodeRoute(NS.waybills, VERBS.waybills.trackingRefresh, s.id) }]);
  }
  rows.push([cardButton(t, view.order.id)]);
  return rows;
}
