/**
 * Етап 8 (S8-1A): довідка бота (простір "h", docs/stage8-design.md §7, §9): команди доступних розділів, номер
 * замовлення текстом, приклади текстових команд (лише коли розбір підключено — INTERPRETER_EXAMPLES; інтеграція ведучого:
 * лише приклади, розділ яких відкритий цьому акторові — працівник не бачить фінансового прикладу), політика
 * персональних даних і чесна позначка: голосові команди й довільні запити до ШІ підготовлено, але НЕ підключено.
 */
import { screenAccess } from "../access.server";
import { NS, VERBS } from "../callbacks";
import { INTERPRETER_EXAMPLES, parseCommand } from "../interpreter";
import { getScreen } from "../registry";
import { bold, card, esc, menuButton, note, respond } from "../render";
import type { BotReply, BotRequest, Screen } from "../types";

/** Рядки команд; ns — розділ, без доступу до якого рядок не показується. */
const COMMAND_LINES: ReadonlyArray<{ key: string; ns?: string }> = [
  { key: "bot.help.cmd.menu" },
  { key: "bot.help.cmd.orders", ns: NS.orders },
  { key: "bot.help.cmd.find", ns: NS.orders },
  { key: "bot.help.cmd.problems", ns: NS.orders },
  { key: "bot.help.cmd.waybills", ns: NS.waybills },
  { key: "bot.help.cmd.stock", ns: NS.stock },
  { key: "bot.help.cmd.production", ns: NS.stock },
  { key: "bot.help.cmd.finance", ns: NS.finance },
  { key: "bot.help.cmd.notifications", ns: NS.notify },
  { key: "bot.help.cmd.settings" },
  { key: "bot.help.cmd.cancel" },
  { key: "bot.help.cmd.logout" },
  { key: "bot.help.cmd.help" },
];

function sectionVisible(req: BotRequest, ns: string | undefined): boolean {
  if (!ns) return true;
  const screen = getScreen(ns);
  return screen !== undefined && screenAccess(screen, req.actor) === "ok";
}

/** Текст довідки для актора (лише доступні розділи). */
export function helpHtml(req: BotRequest): string {
  const t = req.t;
  const commands = COMMAND_LINES.filter((l) => sectionVisible(req, l.ns)).map((l) => esc(t(l.key)));
  // Приклад показується, лише якщо розділ, куди веде його розбір, відкритий цьому акторові.
  const examples = INTERPRETER_EXAMPLES[req.locale].filter((e) => {
    const intent = parseCommand(e, req.locale);
    return intent === null || sectionVisible(req, intent.route.ns);
  });
  const blocks: string[] = [card(t("bot.help.title"), [esc(t("bot.help.intro"))]), [bold(t("bot.help.commandsTitle")), ...commands].join("\n")];
  if (sectionVisible(req, NS.orders)) blocks.push(esc(t("bot.help.numbers")));
  if (examples.length > 0) blocks.push([bold(t("bot.help.examplesTitle")), ...examples.map((e) => `• ${esc(e)}`)].join("\n"));
  blocks.push(esc(t(`bot.help.privacy.${req.policy.personalData}`)), esc(t("bot.help.notConnected")));
  return blocks.join("\n\n");
}

async function showHelp(req: BotRequest): Promise<BotReply> {
  return respond(req, helpHtml(req), [[menuButton(req.t)]], note("h.m"));
}

export const HELP_SCREEN: Screen = {
  ns: NS.help,
  requiredAny: [],
  verbs: { [VERBS.entry]: showHelp },
};
