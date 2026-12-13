/**
 * Навігація: шість основних розділів у меню й сторінка «Інше» (/more) з другорядними модулями.
 * Описи модулів (`nav.desc.<ключ розділу>`, `.related` — пункт веде на пов'язану частину) — на сторінці «Інше»; ключі
 * для кожного реалізованого розділу перевіряє tests/ops/navigation.
 */
import type { MessageModule } from "../types";

const messages: MessageModule = {
  uk: {
    "nav.more": "Інше",
    "nav.moreTab": "Ще",
    "nav.group.main": "Основне",
    "nav.group.more": "Інші модулі",
    "nav.more.subtitle": "Модулі поза основним меню",
    "nav.more.empty": "Для вашої ролі інших модулів немає.",
    "nav.more.phone": "Налаштування й вигляд",
    "nav.desc.settings": "Відправник, перевізники, автоматизація",
    "nav.desc.picking": "Черга пакування замовлень із накладною",
    "nav.desc.products": "Митні дані, вага й габарити варіантів",
    "nav.desc.returns": "Повернення та історія замовлень",
    "nav.desc.production": "Виробничі партії, надходження й брак",
    "nav.desc.finance": "Оборот, прибуток і витрати",
    "nav.desc.analytics": "Прибуток, продажі, країни, прогноз",
    "nav.desc.analytics.related": "Аналітика складу: продажі, запас, ризики",
    "nav.desc.countryRules": "Правила перевірки даних замовлень",
    "nav.desc.staff": "Ролі й права доступу працівників",
    "nav.desc.telegram": "Бот: замовлення, склад і сповіщення",
  },
  en: {
    "nav.more": "More",
    "nav.moreTab": "More",
    "nav.group.main": "Main",
    "nav.group.more": "Other modules",
    "nav.more.subtitle": "Modules outside the main menu",
    "nav.more.empty": "There are no other modules for your role.",
    "nav.more.phone": "Settings and appearance",
    "nav.desc.settings": "Sender, carriers, automation",
    "nav.desc.picking": "Packing queue for orders with a waybill",
    "nav.desc.products": "Customs data, weight and dimensions of variants",
    "nav.desc.returns": "Returns and order history",
    "nav.desc.production": "Production batches, receipts and defects",
    "nav.desc.finance": "Turnover, profit and costs",
    "nav.desc.analytics": "Profit, sales, countries, forecast",
    "nav.desc.analytics.related": "Warehouse analytics: sales, cover, risks",
    "nav.desc.countryRules": "Rules for order data validation",
    "nav.desc.staff": "Staff roles and access rights",
    "nav.desc.telegram": "Bot: orders, stock and notifications",
  },
};

export default messages;
