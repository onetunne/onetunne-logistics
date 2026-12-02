/**
 * Етап 8: тексти — транспорт Telegram: підключення бота, команди меню, опис (S8-1B). docs/stage8-design.md §16: кожен пакет додає ключі лише у свій модуль.
 * Ключі бота: bot.<розділ>.* (HTML для Telegram екранує ядро — render.ts; тут лише звичайний текст і плейсхолдери {x}).
 *
 * Межі Telegram (tests/stage8/telegram/setup.test.ts): опис команди 1–256 символів (T56), опис бота ≤ 512, короткий
 * опис ≤ 120 (T89). Коди помилок {code} — від клієнта Bot API (api_401, timeout …); текст Telegram не показується.
 */
import type { MessageModule } from "../types";

const messages: MessageModule = {
  uk: {
    // Команди меню (setMyCommands, §7). /finance — лише власнику (сервер однаково перевіряє права, T105).
    "bot.telegram.cmd.start": "Почати роботу або прив'язати Telegram",
    "bot.telegram.cmd.menu": "Головне меню",
    "bot.telegram.cmd.orders": "Замовлення: нові, без накладної, проблемні",
    "bot.telegram.cmd.find": "Знайти замовлення за номером",
    "bot.telegram.cmd.problems": "Проблемні замовлення",
    "bot.telegram.cmd.waybills": "Накладні, документи й відстеження",
    "bot.telegram.cmd.stock": "Склад: залишки й низькі залишки",
    "bot.telegram.cmd.production": "Виробничі партії",
    "bot.telegram.cmd.finance": "Фінанси (лише власник)",
    "bot.telegram.cmd.notifications": "Налаштування сповіщень",
    "bot.telegram.cmd.settings": "Налаштування бота",
    "bot.telegram.cmd.lang": "Мова / Language",
    "bot.telegram.cmd.help": "Довідка й список команд",
    "bot.telegram.cmd.cancel": "Скасувати поточну дію",
    "bot.telegram.cmd.logout": "Відв'язати цей Telegram",
    // Опис бота (setMyDescription — порожній чат, T90) і короткий опис (setMyShortDescription — профіль бота).
    "bot.telegram.description":
      "Приватний бот ONE TUNNE Logistics для власника й працівників: замовлення, накладні, склад, виробництво й сповіщення. " +
      "Щоб користуватися ботом, відкрийте застосунок → «Telegram» → «Прив'язати мій Telegram» і перейдіть за посиланням. " +
      "Для інших користувачів бот недоступний.",
    "bot.telegram.shortDescription": "Приватний бот ONE TUNNE Logistics: замовлення, накладні, склад і сповіщення для працівників.",
    // Підключення (сторінка «Telegram», лише власник).
    "bot.telegram.setup.noToken":
      "Токен бота не задано. Додайте змінну TELEGRAM_BOT_TOKEN на сервері (Render → Environment) і розгорніть сервіс.",
    "bot.telegram.setup.httpsRequired":
      "Адреса застосунку має бути https://домен (без шляху й параметрів; порт — 443, 80, 88 або 8443).",
    "bot.telegram.setup.tokenRejected":
      "Telegram не прийняв токен бота (код {code}). Перевірте TELEGRAM_BOT_TOKEN або отримайте новий токен у @BotFather (/token).",
    "bot.telegram.setup.unreachable": "Не вдалося зв'язатися з Telegram (код {code}). Спробуйте пізніше.",
    "bot.telegram.setup.rateLimited": "Telegram просить зачекати {seconds} с. Спробуйте пізніше.",
    "bot.telegram.setup.noUsername": "Telegram не повернув ім'я бота. Перевірте бота в @BotFather.",
    "bot.telegram.setup.webhookFailed":
      "Telegram не прийняв адресу вебхука (код {code}). Перевірте, що застосунок доступний за HTTPS без переадресацій.",
    "bot.telegram.setup.disconnectFailed": "Не вдалося відключити вебхук (код {code}). Спробуйте пізніше.",
    "bot.telegram.setup.failed": "Помилка Telegram (код {code}). Спробуйте пізніше.",
    "bot.telegram.setup.warning.commands": "Бота підключено, але меню команд не оновлено (код {code}). Повторіть підключення пізніше.",
    "bot.telegram.setup.warning.description": "Бота підключено, але опис не оновлено (код {code}). Повторіть підключення пізніше.",
    "bot.telegram.setup.warning.shortDescription":
      "Бота підключено, але короткий опис не оновлено (код {code}). Повторіть підключення пізніше.",
    // Стан (жива перевірка getWebhookInfo; telegramStatusMessage).
    "bot.telegram.status.webhook_not_set": "Вебхук у Telegram не встановлено — натисніть «Підключити бота» (або «Підключити ще раз», якщо бота вже підключено).",
    "bot.telegram.status.webhook_mismatch": "Вебхук у Telegram веде на іншу адресу — натисніть «Підключити бота» (або «Підключити ще раз», якщо бота вже підключено).",
    "bot.telegram.status.webhook_delivery_failed":
      "Telegram не зміг доставити оновлення за останню добу. Якщо змінювали токен бота — натисніть «Підключити ще раз».",
    "bot.telegram.status.no_username": "Telegram не повернув ім'я бота. Перевірте бота в @BotFather.",
    "bot.telegram.status.apiError": "Помилка Telegram (код {code}).",
  },
  en: {
    "bot.telegram.cmd.start": "Start or link your Telegram",
    "bot.telegram.cmd.menu": "Main menu",
    "bot.telegram.cmd.orders": "Orders: new, without waybill, problems",
    "bot.telegram.cmd.find": "Find an order by number",
    "bot.telegram.cmd.problems": "Problem orders",
    "bot.telegram.cmd.waybills": "Waybills, documents and tracking",
    "bot.telegram.cmd.stock": "Warehouse: stock and low stock",
    "bot.telegram.cmd.production": "Production batches",
    "bot.telegram.cmd.finance": "Finance (owner only)",
    "bot.telegram.cmd.notifications": "Notification settings",
    "bot.telegram.cmd.settings": "Bot settings",
    "bot.telegram.cmd.lang": "Language / Мова",
    "bot.telegram.cmd.help": "Help and list of commands",
    "bot.telegram.cmd.cancel": "Cancel the current action",
    "bot.telegram.cmd.logout": "Unlink this Telegram",
    "bot.telegram.description":
      "Private ONE TUNNE Logistics bot for the owner and staff: orders, waybills, warehouse, production and notifications. " +
      "To use the bot, open the app → “Telegram” → “Link my Telegram” and follow the link. " +
      "The bot is not available to other users.",
    "bot.telegram.shortDescription": "Private ONE TUNNE Logistics bot: orders, waybills, warehouse and notifications for staff.",
    "bot.telegram.setup.noToken": "The bot token is not set. Add the TELEGRAM_BOT_TOKEN variable on the server (Render → Environment) and deploy.",
    "bot.telegram.setup.httpsRequired": "The app address must be https://domain (no path or parameters; port 443, 80, 88 or 8443).",
    "bot.telegram.setup.tokenRejected":
      "Telegram did not accept the bot token (code {code}). Check TELEGRAM_BOT_TOKEN or get a new token from @BotFather (/token).",
    "bot.telegram.setup.unreachable": "Could not reach Telegram (code {code}). Please try again later.",
    "bot.telegram.setup.rateLimited": "Telegram asks to wait {seconds} s. Please try again later.",
    "bot.telegram.setup.noUsername": "Telegram did not return the bot username. Check the bot in @BotFather.",
    "bot.telegram.setup.webhookFailed":
      "Telegram did not accept the webhook address (code {code}). Check that the app is reachable over HTTPS without redirects.",
    "bot.telegram.setup.disconnectFailed": "Could not remove the webhook (code {code}). Please try again later.",
    "bot.telegram.setup.failed": "Telegram error (code {code}). Please try again later.",
    "bot.telegram.setup.warning.commands": "The bot is connected, but the command menu was not updated (code {code}). Connect again later.",
    "bot.telegram.setup.warning.description": "The bot is connected, but the description was not updated (code {code}). Connect again later.",
    "bot.telegram.setup.warning.shortDescription":
      "The bot is connected, but the short description was not updated (code {code}). Connect again later.",
    "bot.telegram.status.webhook_not_set": "The webhook is not set in Telegram — press “Connect the bot” (or “Connect again” if the bot is already connected).",
    "bot.telegram.status.webhook_mismatch": "The Telegram webhook points to another address — press “Connect the bot” (or “Connect again” if the bot is already connected).",
    "bot.telegram.status.webhook_delivery_failed":
      "Telegram could not deliver updates during the last day. If you changed the bot token, press “Connect again”.",
    "bot.telegram.status.no_username": "Telegram did not return the bot username. Check the bot in @BotFather.",
    "bot.telegram.status.apiError": "Telegram error (code {code}).",
  },
};

export default messages;
