/**
 * Контроль доставки: центр проблемних замовлень (monitoring.*), сповіщення власнику про проблеми
 * (bot.monitoring.alert.*) і щоденний короткий звіт (bot.monitoring.daily.*). Лише кількості, номери замовлень,
 * країни й тривалості — без персональних даних і сум.
 */
import type { MessageModule } from "../types";

const messages: MessageModule = {
  uk: {
    "bot.notify.msg.problem_alert.one": "🚨 Проблемне замовлення",
    "bot.notify.msg.problem_alert.many": "🚨 Проблемні замовлення: {count}",
    "bot.monitoring.daily.title": "🗓️ Короткий звіт за {day}",
    "bot.monitoring.daily.line.newPaid": "Нових оплачених замовлень: {count}",
    "bot.monitoring.daily.line.noWaybill": "Без накладної: {count}",
    "bot.monitoring.daily.line.notHandedOver": "Накладна є, не передано перевізнику: {count}",
    "bot.monitoring.daily.line.inTransit": "У дорозі: {count}",
    "bot.monitoring.daily.line.customs": "На митниці: {count}",
    "bot.monitoring.daily.line.delivered": "Доставлено за день: {count}",
  },
  en: {
    "bot.notify.msg.problem_alert.one": "🚨 Problem order",
    "bot.notify.msg.problem_alert.many": "🚨 Problem orders: {count}",
    "bot.monitoring.daily.title": "🗓️ Short report for {day}",
    "bot.monitoring.daily.line.newPaid": "New paid orders: {count}",
    "bot.monitoring.daily.line.noWaybill": "Without a waybill: {count}",
    "bot.monitoring.daily.line.notHandedOver": "Waybill created, not handed over: {count}",
    "bot.monitoring.daily.line.inTransit": "In transit: {count}",
    "bot.monitoring.daily.line.customs": "At customs: {count}",
    "bot.monitoring.daily.line.delivered": "Delivered today: {count}",
  },
};

export default messages;
