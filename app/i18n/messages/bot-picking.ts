/**
 * Комплектація в Telegram: картка нового оплаченого замовлення працівнику (bot.picking.card.*) і дії комплектації
 * (bot.picking.*). У картці — лише номер замовлення, країна, товари каталогу, кількості, коробка, комплектація й коди
 * приміток; персональних даних покупця немає (нотатка покупця — лише на явний запит кнопкою).
 */
import type { MessageModule } from "../types";

const messages: MessageModule = {
  uk: {
    "bot.picking.card.title": "📦 Зібрати замовлення {order}",
    "bot.picking.card.box": "Коробка: {box}",
    "bot.picking.card.open": "Відкрити замовлення",
  },
  en: {
    "bot.picking.card.title": "📦 Pick order {order}",
    "bot.picking.card.box": "Box: {box}",
    "bot.picking.card.open": "Open order",
  },
};

export default messages;
