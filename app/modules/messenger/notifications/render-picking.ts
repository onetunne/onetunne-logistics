/**
 * Картка комплектації працівнику (вид picking_card) — ЧИСТА функція: payload → фото товарів + повідомлення з кнопками.
 * Без персональних даних: лише номер замовлення, країна, товари каталогу (назва, варіант, артикул, фото), кількості,
 * коробка, комплектація й коди приміток (текст коментаря покупця — лише на явний запит у боті, pk:note).
 *
 * - Фото: по одному на позицію з фото (≤ PICKING_CARD_LIMITS.photos), підпис — назва, варіант (модель / колір / розмір),
 *   артикул і кількість. Кожна позиція окремо — кілька товарів не зливаються в один рядок.
 * - Повідомлення керування: номер, країна, позиції з кількостями, комплектація, коробка, примітки й кнопки
 *   «✋ Взяти в роботу» (pk:take) і «📋 Відкрити» (pk:c) — у межах каналу (≤ 8 рядків, ≤ 3 кнопки в рядку).
 * Відправник надсилає фото ДО повідомлення: 2–10 — одним альбомом (sendMediaGroup, без звуку), одне — окремим фото;
 * альбом, який канал не прийняв, — окремими фото (із запасним завантаженням з CDN Shopify); фото, яке канал не прийняв,
 * не зупиняє повідомлення (sender.server.ts).
 */
import { localizeCountry } from "~/i18n/localize";
import type { TFunction } from "~/i18n";
import type { Locale } from "~/i18n/types";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { bold, esc, truncate } from "../render";
import { PICKING_CARD_LIMITS, type PICKING_NOTE_CODES, type PickingCardPayload } from "./payloads";
import type { RenderedNotification } from "./render";

type NoteCode = (typeof PICKING_NOTE_CODES)[number];

/** Межа підпису фото (Telegram — 1024 символи після розбору розмітки; тут — з запасом і для HTML). */
export const PICKING_CAPTION_MAX = 1024;
/** Довжини в повідомленні керування (повні назви — у підписах фото й у картці бота). */
const LIST_TITLE_MAX = 80;
const LIST_VARIANT_MAX = 60;
/** Довжини в підписі фото. */
const CAPTION_TITLE_MAX = 150;
const CAPTION_VARIANT_MAX = 120;
const CAPTION_SKU_MAX = 60;

/** Примітки над переліком (пріоритет) і в кінці картки. */
const PRIORITY_NOTES: readonly NoteCode[] = ["urgent", "high_priority"];
const BOX_NOTES: readonly NoteCode[] = ["box_by_weight_only", "no_box_fits"];

type PickingItemPayload = PickingCardPayload["items"][number];

/** Підпис фото позиції: назва (жирним), варіант, артикул, кількість. */
export function pickingPhotoCaption(t: TFunction, item: PickingItemPayload): string {
  const build = (titleMax: number, withDetails: boolean) =>
    [
      bold(truncate(item.title, titleMax)),
      withDetails && item.variant ? esc(truncate(item.variant, CAPTION_VARIANT_MAX)) : null,
      withDetails && item.sku ? esc(t("bot.picking.photo.sku", { sku: truncate(item.sku, CAPTION_SKU_MAX) })) : null,
      bold(t("bot.picking.photo.qty", { count: item.quantity })),
    ]
      .filter((x): x is string => x !== null)
      .join("\n");
  const full = build(CAPTION_TITLE_MAX, true);
  return full.length <= PICKING_CAPTION_MAX ? full : build(60, false);
}

/** Фото позицій (лише з адресою фото), не більше PICKING_CARD_LIMITS.photos. */
export function pickingPhotos(t: TFunction, items: readonly PickingItemPayload[]): Array<{ url: string; caption: string }> {
  return items
    .filter((i): i is PickingItemPayload & { imageUrl: string } => typeof i.imageUrl === "string" && i.imageUrl.length > 0)
    .slice(0, PICKING_CARD_LIMITS.photos)
    .map((i) => ({ url: i.imageUrl, caption: pickingPhotoCaption(t, i) }));
}

/** Рядок позиції в переліку: «1. Назва — Варіант · SKU — × 2». */
export function pickingItemLine(t: TFunction, item: Pick<PickingItemPayload, "title" | "variant" | "sku" | "quantity">, index: number): string {
  const parts = [`${index + 1}. ${esc(truncate(item.title, LIST_TITLE_MAX))}`];
  if (item.variant) parts.push(` — ${esc(truncate(item.variant, LIST_VARIANT_MAX))}`);
  if (item.sku) parts.push(` · ${esc(truncate(item.sku, CAPTION_SKU_MAX))}`);
  parts.push(` — ${bold(t("bot.picking.card.qty", { count: item.quantity }))}`);
  return parts.join("");
}

/** Текст коду примітки. */
export function pickingNoteText(t: TFunction, code: NoteCode): string {
  return t(`bot.picking.note.${code}`);
}

export function renderPickingCard(t: TFunction, locale: Locale, p: PickingCardPayload): RenderedNotification {
  const units = p.items.reduce((s, i) => s + i.quantity, 0) + (p.omittedUnits ?? 0);
  const lines: string[] = [bold(t("bot.picking.card.title", { order: p.orderNumber }))];
  if (p.country) lines.push(`${esc(t("bot.picking.card.country"))}: ${bold(localizeCountry(p.country, locale))}`);
  for (const code of PRIORITY_NOTES) if (p.notes.includes(code)) lines.push(esc(pickingNoteText(t, code)));
  if (p.test) lines.push(esc(t("bot.picking.card.test")));

  lines.push("", bold(t("bot.picking.card.items", { count: units })));
  p.items.forEach((item, i) => lines.push(pickingItemLine(t, item, i)));
  if (p.omittedLines) lines.push(esc(t("bot.picking.card.moreItems", { count: p.omittedLines })));
  // Фото — лише перші PICKING_CARD_LIMITS.photos позицій з фото (межа альбому Telegram): решта — у застосунку.
  const withPhoto = p.items.filter((i) => typeof i.imageUrl === "string" && i.imageUrl.length > 0).length;
  if (withPhoto > PICKING_CARD_LIMITS.photos) lines.push(esc(t("bot.picking.card.morePhotos", { shown: PICKING_CARD_LIMITS.photos, count: withPhoto })));

  if (p.kit.length > 0) {
    lines.push("", bold(t("bot.picking.card.kit")));
    for (const k of p.kit) lines.push(`• ${esc(truncate(k.name, LIST_TITLE_MAX))} — ${bold(t("bot.picking.card.qty", { count: k.quantity }))}`);
  }

  lines.push("", p.box ? `${esc(t("bot.picking.card.boxLabel"))}: ${bold(p.box.name)}` : esc(t("bot.picking.card.noBox")));
  for (const code of BOX_NOTES) if (p.notes.includes(code)) lines.push(esc(pickingNoteText(t, code)));

  const rest = p.notes.filter((c) => !PRIORITY_NOTES.includes(c) && !BOX_NOTES.includes(c));
  if (rest.length > 0) {
    lines.push("", bold(t("bot.picking.card.notes")));
    for (const code of rest) lines.push(esc(pickingNoteText(t, code)));
  }

  const photos = pickingPhotos(t, p.items);
  return {
    html: lines.join("\n"),
    buttons: [
      [
        { text: t("bot.picking.btn.take"), callback: encodeRoute(NS.picking, VERBS.picking.take, p.orderId) },
        { text: t("bot.picking.btn.open"), callback: encodeRoute(NS.picking, VERBS.picking.card, p.orderId) },
      ],
    ],
    ...(photos.length > 0 ? { photos } : {}),
  };
}
