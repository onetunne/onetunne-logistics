/**
 * Етап 8 (S8-3A): налаштування сповіщень прив'язки (бот «🔔 Сповіщення» і сторінка «Telegram», docs/stage8-design.md
 * §10, §12): діючі значення = значення прив'язки поверх типових значень ролі (types.ts effectivePrefs); зміна — лише своєї
 * АКТИВНОЇ прив'язки (updateLinkPrefs з actorId і, за потреби, expectedVersion — CAS).
 *
 * МАЄ: тип, недоступний актору (фінансовий / критичний працівнику, склад без warehouse.view), не вмикається — ForbiddenError;
 * час і день щоденного звіту змінює лише той, хто може його отримувати (власник із finance.view).
 */
import { and, eq } from "drizzle-orm";
import { messengerLinks } from "~/db/schema";
import { ForbiddenError } from "~/domain/permissions";
import type { ServiceContext } from "~/server/types";
import type { DailyReportDay, MessengerChannel, NotificationType } from "../constants";
import { linkPrefsPatchSchema, toLinkView, updateLinkPrefs } from "../links.server";
import type { LinkView } from "../types";
import { canReceiveType, effectivePrefs, NOTIFICATION_RULES, type EffectivePrefs } from "./types";

export interface NotificationPrefsPatch {
  enabled?: Partial<Record<NotificationType, boolean>>;
  dailyReportTime?: string;
  dailyReportDay?: DailyReportDay;
}

/**
 * Зміна налаштувань сповіщень ВЛАСНОЇ активної прив'язки (ctx.actor — її користувач). Недійсний patch → ZodError;
 * недоступний тип / час звіту не власнику → ForbiddenError; чужа / неактивна прив'язка → NotFoundError; версія не та →
 * ConflictError.
 */
export async function updateNotificationPrefs(
  ctx: Pick<ServiceContext, "db" | "actor" | "now">,
  linkId: string,
  patch: NotificationPrefsPatch,
  opts: { expectedVersion?: number } = {},
): Promise<LinkView> {
  const p = linkPrefsPatchSchema.parse(patch);
  for (const type of Object.keys(p.enabled ?? {}) as NotificationType[]) {
    if (!canReceiveType(ctx.actor, type)) throw new ForbiddenError(NOTIFICATION_RULES[type].requiredPermission);
  }
  if ((p.dailyReportTime !== undefined || p.dailyReportDay !== undefined) && !canReceiveType(ctx.actor, "daily_finance_report")) {
    throw new ForbiddenError(NOTIFICATION_RULES.daily_finance_report.requiredPermission);
  }
  return updateLinkPrefs(ctx.db, linkId, p, {
    actorId: ctx.actor.id,
    ...(opts.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
    now: ctx.now(),
  });
}

export interface NotificationSettings {
  link: LinkView;
  effective: EffectivePrefs;
}

/** Налаштування сповіщень активної прив'язки ПОТОЧНОГО користувача в каналі (для сторінки «Telegram») або null. */
export async function loadNotificationSettings(
  ctx: Pick<ServiceContext, "db" | "actor" | "now">,
  channel: MessengerChannel = "telegram",
): Promise<NotificationSettings | null> {
  const [row] = await ctx.db
    .select()
    .from(messengerLinks)
    .where(and(eq(messengerLinks.channel, channel), eq(messengerLinks.actorId, ctx.actor.id), eq(messengerLinks.status, "active")));
  if (!row) return null;
  const link = toLinkView(row, ctx.now());
  return { link, effective: effectivePrefs(link.prefs, ctx.actor) };
}
