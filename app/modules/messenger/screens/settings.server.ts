/**
 * Етап 8 (S8-1A): налаштування чату (простір "cfg", docs/stage8-design.md §5.6, §7): мова прив'язки (uk / en),
 * пояснення політики персональних даних (власник бачить поточний режим і де його змінити — сторінка «Телеграм» у
 * застосунку) і «Відв'язати цей чат» → підтвердження → дія link.logout (unlinkLink, audit telegram.unlinked via bot).
 */
import { z } from "zod";
import { can } from "~/domain/permissions";
import { isLocale, makeT } from "~/i18n";
import { DomainError } from "~/lib/errors";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { confirmationReply } from "../confirm.server";
import { unlinkLink, updateLinkLocale } from "../links.server";
import { backButton, card, esc, kv, menuButton, note, respond } from "../render";
import type { ActionDefinition, BotReply, BotRequest, Screen } from "../types";
import { mainMenuReply } from "./menu.server";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Дія «відв'язати цей чат» (підтвердження в боті). */
export const LOGOUT_ACTION_NAME = "link.logout";
/** Маршрут «Налаштування» (головна сторінка розділу). */
const SETTINGS_HOME = encodeRoute(NS.settings, VERBS.entry);

function isOwner(req: BotRequest): boolean {
  return req.actor.role === "owner" && can(req.actor, "settings.manage");
}

async function settingsHome(req: BotRequest): Promise<BotReply> {
  const t = req.t;
  const lines = [
    kv(t("bot.settings.languageLabel"), t(`bot.settings.languageName.${req.locale}`)),
    isOwner(req) ? kv(t("bot.settings.pdModeLabel"), t(`bot.settings.pdModeName.${req.policy.personalData}`)) : null,
  ];
  return respond(
    req,
    card(t("bot.settings.title"), lines),
    [
      [
        { text: t("bot.settings.langUk"), callback: encodeRoute(NS.settings, VERBS.settings.language, "uk") },
        { text: t("bot.settings.langEn"), callback: encodeRoute(NS.settings, VERBS.settings.language, "en") },
      ],
      [{ text: t("bot.settings.pdButton"), callback: encodeRoute(NS.settings, VERBS.settings.personalData) }],
      [{ text: t("bot.settings.logoutButton"), callback: encodeRoute(NS.settings, VERBS.settings.logout) }],
      [menuButton(t)],
    ],
    note("cfg.m"),
  );
}

async function setLanguage(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const locale = args[0];
  if (args.length !== 1 || !isLocale(locale)) {
    return { actions: [{ kind: "answer", callbackId: "", text: req.t("bot.core.stale") }], journal: note("cfg.lang", "invalid") };
  }
  const updated = await updateLinkLocale(req.ctx.db, req.link.id, locale, req.ctx.now());
  if (!updated) throw new DomainError("bot.core.accessDisabled", 403);
  const t = makeT(locale);
  req.link.locale = locale;
  // Нова мова — нова постійна клавіатура (підписи розділів), тому — нове повідомлення меню.
  const reply = mainMenuReply({ actor: req.actor, caps: req.caps, t }, t("bot.settings.languageChanged"));
  return { actions: reply.actions, journal: note("cfg.lang", "ok", { type: "link", id: req.link.id }) };
}

async function personalDataInfo(req: BotRequest): Promise<BotReply> {
  const t = req.t;
  const mode = req.policy.personalData;
  const lines = [
    isOwner(req) ? kv(t("bot.settings.pdModeLabel"), t(`bot.settings.pdModeName.${mode}`)) : null,
    esc(t(`bot.settings.pd.${mode}`)),
    isOwner(req) ? esc(t("bot.settings.pdOwnerHint")) : null,
  ];
  return respond(req, card(t("bot.settings.pdTitle"), lines), [[backButton(t, SETTINGS_HOME)]], note("cfg.pd"));
}

async function logoutPreview(req: BotRequest): Promise<BotReply> {
  const t = req.t;
  return confirmationReply(req, {
    action: LOGOUT_ACTION_NAME,
    payload: { linkId: req.link.id },
    html: card(t("bot.settings.logoutTitle"), [esc(t("bot.settings.logoutConfirm"))]),
    journalAction: "cfg.out",
  });
}

const logoutPayload = z.object({ linkId: z.string().regex(UUID_RE) }).strict();

/** «Відв'язати цей чат» після підтвердження: лише своя активна прив'язка цього чату. */
export const LOGOUT_ACTION: ActionDefinition<z.infer<typeof logoutPayload>> = {
  name: LOGOUT_ACTION_NAME,
  permissions: [],
  async: false,
  parse: (payload) => logoutPayload.parse(payload),
  execute: async (req) => {
    const t = req.t;
    if (req.payload.linkId !== req.link.id) return { html: esc(t("bot.core.stale")), outcome: "invalid", code: "other_link" };
    const row = await unlinkLink(req.ctx.db, { linkId: req.link.id, actor: req.actor, now: req.ctx.now(), via: "bot" });
    if (!row) return { html: esc(t("bot.confirm.alreadyDone")), outcome: "refused", code: "not_linked" };
    return {
      html: card(t("bot.settings.loggedOut"), [esc(t("bot.settings.loggedOutHint"))]),
      outcome: "ok",
      code: "unlinked",
      targetType: "link",
      targetId: row.id,
      // Постійну клавіатуру прибирає лише нове повідомлення (редагування її не несе).
      extra: [{ kind: "message", html: esc(t("bot.settings.keyboardRemoved")), replyKeyboard: "remove" }],
    };
  },
};

export const SETTINGS_SCREEN: Screen = {
  ns: NS.settings,
  requiredAny: [],
  verbs: {
    [VERBS.entry]: settingsHome,
    [VERBS.settings.language]: setLanguage,
    [VERBS.settings.personalData]: personalDataInfo,
    [VERBS.settings.logout]: logoutPreview,
  },
};

export const SETTINGS_ACTIONS: ActionDefinition[] = [LOGOUT_ACTION as unknown as ActionDefinition];
