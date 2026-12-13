/**
 * Картка комплектації працівнику (вид picking_card) — ЧИСТА функція: payload → фото товарів + повідомлення з кнопками.
 * Без персональних даних: лише номер замовлення, країна, товари каталогу (назва, варіант, артикул, фото), кількості,
 * коробка, комплектація й коди приміток. Кнопки дій — простір імен бота комплектації (modules/messenger/picking).
 *
 * Початкова реалізація (WP0): текст + кнопка «Відкрити замовлення». Фото й кнопки дій додає пакет комплектації.
 */
import { localizeCountry } from "~/i18n/localize";
import type { TFunction } from "~/i18n";
import type { Locale } from "~/i18n/types";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { bold, esc } from "../render";
import type { PickingCardPayload } from "./payloads";
import type { RenderedNotification } from "./render";

export function renderPickingCard(t: TFunction, locale: Locale, p: PickingCardPayload): RenderedNotification {
  const lines: string[] = [];
  lines.push(bold(t("bot.picking.card.title", { order: esc(p.orderNumber) })));
  if (p.country) lines.push(esc(localizeCountry(p.country, locale)));
  for (const item of p.items) {
    const variant = item.variant ? ` — ${esc(item.variant)}` : "";
    lines.push(`• ${esc(item.title)}${variant} × ${item.quantity}`);
  }
  if (p.box) lines.push(t("bot.picking.card.box", { box: esc(p.box.name) }));
  return {
    html: lines.join("\n"),
    buttons: [[{ text: t("bot.picking.card.open"), callback: encodeRoute(NS.orders, VERBS.orders.card, p.orderId) }]],
  };
}
