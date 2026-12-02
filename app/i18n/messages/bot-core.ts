/**
 * Етап 8: тексти — ядро бота: меню, прив'язка, підтвердження, помилки, мова, допомога (S8-1A). docs/stage8-design.md §16: кожен пакет додає ключі лише у свій модуль.
 * Ключі бота: bot.<розділ>.* (HTML для Telegram екранує ядро — render.ts; тут лише звичайний текст і плейсхолдери {x}).
 */
import type { MessageModule } from "../types";

const messages: MessageModule = {
  uk: {},
  en: {},
};

export default messages;
