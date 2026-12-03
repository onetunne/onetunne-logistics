/**
 * Етап 8 (S8-1B): POST /telegram/webhook — вебхук Telegram-бота (docs/stage8-design.md §5.1, §6).
 *
 * Ресурсний маршрут (без компонента) поза макетами /app і /demo: Telegram надсилає оновлення сервер-сервер, без сесії й
 * без Origin (T16), тож автентифікація — лише секретний заголовок X-Telegram-Bot-Api-Secret-Token (T24 / T25), який
 * перевіряє handleTelegramWebhook ДО читання тіла. Коди: 404 — немає TELEGRAM_BOT_TOKEN (до будь-якої обробки, і для
 * GET, і для POST — A2) або робоче середовище без DATABASE_URL; 405 — не POST (за наявності токена); 413 — тіло
 * > 64 КБ; 401 — невірний / відсутній секрет; 400 — не JSON; 503 — середовище недоступне або ядро не записало оновлення
 * (Telegram повторить); 200 — оновлення прийнято (зокрема проігноровані й ті, на яких ядро впало після запису в журнал).
 * Бот, вимкнений власником (telegram.enabled = false), — НЕ 404: оновлення приймається (200), а ядро відповідає
 * прив'язаному чату «Бот вимкнено власником» (не частіше разу на годину).
 * Демо (DEMO_MODE): той самий вебхук обслуговує демо-базу (вигадані дані) — §6.
 */
import type { ActionFunctionArgs } from "react-router";
import { processInbound } from "~/modules/messenger/core.server";
import { telegramBotToken } from "~/modules/telegram/setup.server";
import { handleTelegramWebhook, loadTelegramCoreDeps } from "~/modules/telegram/webhook.server";

export function loader() {
  // Без токена бота маршруту «немає» для будь-якого методу (як POST), з токеном — лише POST.
  if (!telegramBotToken()) return new Response(null, { status: 404 });
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

export async function action({ request }: ActionFunctionArgs) {
  const token = telegramBotToken();
  if (!token) return new Response(null, { status: 404 });
  return handleTelegramWebhook(request, { token, loadDeps: () => loadTelegramCoreDeps(token), processInbound });
}
