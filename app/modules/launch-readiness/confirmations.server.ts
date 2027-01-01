/**
 * Дві відповіді власника одним дотиком на сторінці «Готовність до запуску» — заяви для митниці від його імені:
 * - confirmManufacturer — «товари виробляємо ми»: номером виробника для митниці ЄС стає номер товару в магазині (SKU);
 * - allowRegistrationAddress — адресу доставки можна передавати як адресу реєстрації покупця (DE, SK, HU, FR).
 *
 * Обидві відповіді власник уже дав у листуванні — їх один раз записує autoconfig/rules-owner.server.ts. Тут — лише людина з роллю власника. Фонове завдання (SYSTEM_ACTOR теж має роль owner) і працівник —
 * відмова. Решта полів розділу «Митні документи» лишається як є; історія й аудит — updateSetting. Повторний дотик нічого не
 * записує. Скасувати відповідь можна у формі «Дані відправника» → «Митні документи».
 */
import type { ActionResult } from "~/components/action-banner";
import { ForbiddenError, requirePermission } from "~/domain/permissions";
import type { SettingsValue } from "~/modules/settings/schema";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import type { ServiceContext } from "~/server/types";

type Customs = SettingsValue<"customs">;

/** version — версія розділу, яку бачив власник (оптимістичне блокування); null — форма пошкоджена. */
async function answer(ctx: ServiceContext, version: number | null, patch: Partial<Customs>, text: "manufacturer" | "registrationAddress"): Promise<ActionResult> {
  requirePermission(ctx.actor, "settings.manage");
  if (ctx.actor.kind !== "user" || ctx.actor.role !== "owner") throw new ForbiddenError("settings.manage");
  const current = (await loadSettings(ctx.db)).values.customs;
  if ((Object.keys(patch) as (keyof Customs)[]).every((key) => current[key] === patch[key])) {
    return { ok: true, message: `readiness.answer.${text}.already`, tone: "info" };
  }
  if (version === null) return { ok: false, error: "error.generic" };
  const saved = await updateSetting(ctx.db, ctx.actor, "customs", { ...current, ...patch }, version);
  return saved.ok ? { ok: true, message: `readiness.answer.${text}.saved` } : { ok: false, error: "error.validation", fieldErrors: saved.fieldErrors };
}

export const confirmManufacturer = (ctx: ServiceContext, version: number | null): Promise<ActionResult> =>
  answer(ctx, version, { manufacturerConfirmed: true }, "manufacturer");

export const allowRegistrationAddress = (ctx: ServiceContext, version: number | null): Promise<ActionResult> =>
  answer(ctx, version, { recipientRegistrationAddress: "shipping", recipientRegistrationAddressConfirmed: true }, "registrationAddress");
