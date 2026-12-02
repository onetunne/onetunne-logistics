/**
 * Етап 8: тексти — склад, виробництво, фінанси, текстові команди (S8-2B). docs/stage8-design.md §16: кожен пакет додає ключі лише у свій модуль.
 * Ключі бота: bot.<розділ>.* (HTML для Telegram екранує ядро — render.ts; тут лише звичайний текст і плейсхолдери {x}).
 */
import type { MessageModule } from "../types";

const messages: MessageModule = {
  uk: {},
  en: {},
};

export default messages;
