/**
 * Етап 8 (S8-1A): головне меню бота (простір "m", docs/stage8-design.md §7): текст і постійна клавіатура розділів
 * «📦 Комплектація» (packing.perform; 2026-12), «📦 Замовлення», «🚚 Накладні», «🏭 Склад», «💰 Фінанси» (лише власник),
 * «🔔 Сповіщення», «⚙️ Налаштування», «❓ Допомога». Розділ показується, лише якщо його екран зареєстровано і він доступний ПОТОЧНОМУ актору (рішення —
 * screenAccess; сервер однаково перевіряє кожну дію). Також дієслово «hide» — «🙈 Приховати» під персональними даними
 * (видаляє повідомлення, під яким кнопка).
 */
import { LOCALES, makeT } from "~/i18n";
import { screenAccess } from "../access.server";
import { NS, VERBS } from "../callbacks";
import { getScreen } from "../registry";
import { card, esc, HIDE_VERB, note } from "../render";
import type { BotReply, BotRequest, OutReplyKeyboard, Screen } from "../types";
import type { Actor } from "~/domain/permissions";

/**
 * Розділи постійної клавіатури (порядок кнопок) і ключі їхніх підписів. «📦 Комплектація» (packing.perform) — першою:
 * головна щоденна робота працівника складу.
 */
export const MENU_SECTIONS = [
  { ns: NS.picking, labelKey: "bot.menu.picking" },
  { ns: NS.orders, labelKey: "bot.menu.orders" },
  { ns: NS.waybills, labelKey: "bot.menu.waybills" },
  { ns: NS.problems, labelKey: "bot.menu.problems" },
  { ns: NS.stock, labelKey: "bot.menu.stock" },
  { ns: NS.finance, labelKey: "bot.menu.finance" },
  { ns: NS.notify, labelKey: "bot.menu.notify" },
  { ns: NS.settings, labelKey: "bot.menu.settings" },
  { ns: NS.help, labelKey: "bot.menu.help" },
] as const;

export type MenuSection = (typeof MENU_SECTIONS)[number];

/** Розділи, які бачить актор: екран зареєстровано і доступ «ok» (фінанси — лише власник). */
export function visibleSections(actor: Actor): MenuSection[] {
  return MENU_SECTIONS.filter((s) => {
    const screen = getScreen(s.ns);
    return screen !== undefined && screenAccess(screen, actor) === "ok";
  });
}

/** Простір імен розділу за текстом кнопки постійної клавіатури (будь-якою мовою: стара клавіатура після зміни мови). */
export function sectionForLabel(text: string): string | null {
  const value = text.trim();
  if (!value) return null;
  for (const locale of LOCALES) {
    const t = makeT(locale);
    for (const s of MENU_SECTIONS) if (t(s.labelKey) === value) return s.ns;
  }
  return null;
}

/** Постійна клавіатура: по 2 розділи в рядку (у межах каналу). */
export function mainMenuKeyboard(req: Pick<BotRequest, "actor" | "t" | "caps">): OutReplyKeyboard {
  const labels = visibleSections(req.actor).map((s) => req.t(s.labelKey));
  const perRow = Math.max(1, Math.min(2, req.caps.maxButtonsPerRow));
  const rows: string[][] = [];
  for (let i = 0; i < labels.length; i += perRow) rows.push(labels.slice(i, i + perRow));
  return { rows, placeholder: req.t("bot.menu.placeholder") };
}

/** Головне меню (нове повідомлення з постійною клавіатурою); intro — звичайний текст перед підказкою. */
export function mainMenuReply(req: Pick<BotRequest, "actor" | "t" | "caps">, intro?: string): BotReply {
  const html = card(req.t("bot.menu.title"), [intro ? esc(intro) : null, esc(req.t("bot.menu.intro"))]);
  return { actions: [{ kind: "message", html, replyKeyboard: mainMenuKeyboard(req) }], journal: note("m.m") };
}

/**
 * «🙈 Приховати»: видалити повідомлення з кнопкою (або замінити текстом «🙈 Приховано.», якщо видалення недоступне).
 * Telegram не видаляє повідомлення, старші за 48 год (T76), — тоді транспорт замінює текст на fallbackHtml без кнопок
 * (D5 / B9; документ так не змінити).
 */
async function hideMessage(req: BotRequest): Promise<BotReply> {
  if (req.event.kind === "callback" && req.messageId !== null) {
    if (req.caps.supportsDelete) {
      return { actions: [{ kind: "delete", messageId: req.messageId, fallbackHtml: esc(req.t("bot.common.hidden")) }], journal: note("m.hide") };
    }
    if (req.caps.supportsEdit) return { actions: [{ kind: "edit", messageId: req.messageId, html: esc(req.t("bot.common.hidden")) }], journal: note("m.hide") };
  }
  return { actions: [{ kind: "answer", callbackId: "", text: req.t("bot.common.hidden") }], journal: note("m.hide", "ignored") };
}

export const MENU_SCREEN: Screen = {
  ns: NS.menu,
  requiredAny: [],
  verbs: {
    [VERBS.entry]: async (req) => mainMenuReply(req),
    [HIDE_VERB]: hideMessage,
  },
};
