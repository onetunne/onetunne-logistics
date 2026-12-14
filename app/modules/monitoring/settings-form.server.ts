/**
 * Пороги контролю на сторінці «Налаштування» (вкладка «Сповіщення»): дані для форми і збереження. Змінює лише власник
 * (settings.manage — перевірка тут і ще раз в updateSetting); версія — оптимістичне блокування (ConflictError).
 */
import { requirePermission, can } from "~/domain/permissions";
import { MONITORING_MAX_OVERRIDES, MONITORING_THRESHOLD_LIMITS, monitoringSchema, type MonitoringSettings } from "~/modules/settings/schema";
import { getSetting, updateSetting } from "~/modules/settings/settings.server";
import type { ServiceContext } from "~/server/types";
import {
  parseMonitoringForm,
  remapOverrideErrors,
  RENOTIFY_LIMITS,
  type MonitoringCarrierOption,
  type MonitoringFormLike,
  type MonitoringSettingsView,
} from "./settings-form";

export function monitoringSettingsView(
  ctx: Pick<ServiceContext, "actor" | "carriers">,
  value: MonitoringSettings,
  version: number,
): MonitoringSettingsView {
  const carriers: MonitoringCarrierOption[] = ctx.carriers.list().map((c) => ({ code: c.code, name: c.displayName }));
  for (const o of value.overrides) {
    if (o.carrierCode && !carriers.some((c) => c.code === o.carrierCode)) carriers.push({ code: o.carrierCode, name: o.carrierCode });
  }
  return {
    value,
    version,
    canManage: can(ctx.actor, "settings.manage"),
    carriers,
    limits: MONITORING_THRESHOLD_LIMITS,
    renotifyLimits: RENOTIFY_LIMITS,
    maxOverrides: MONITORING_MAX_OVERRIDES,
  };
}

export type MonitoringSaveResult =
  | { ok: true; message: string }
  | { ok: false; error: string; fieldErrors?: Record<string, string> };

/** Дія `saveMonitoring`: права → версія → розбір форми → updateSetting (помилки — за рядками форми). */
export async function saveMonitoringForm(ctx: Pick<ServiceContext, "db" | "actor">, form: MonitoringFormLike): Promise<MonitoringSaveResult> {
  requirePermission(ctx.actor, "settings.manage");
  const rawVersion = typeof form.get("expectedVersion") === "string" ? String(form.get("expectedVersion")) : "";
  if (!/^\d{1,9}$/.test(rawVersion)) return { ok: false, error: "error.generic" };
  const stored = await getSetting(ctx.db, "monitoring");
  const parsed = parseMonitoringForm(form, stored);
  if (Object.keys(parsed.errors).length > 0) {
    // Помилки рядків (порожня область, повтор пари) — разом з помилками схеми решти полів (одна відповідь на все).
    const check = monitoringSchema.safeParse(parsed.input);
    const schemaErrors: Record<string, string> = {};
    if (!check.success) for (const issue of check.error.issues) schemaErrors[issue.path.join(".") || "_"] ??= issue.message;
    return { ok: false, error: "error.validation", fieldErrors: { ...remapOverrideErrors(schemaErrors, parsed.formIndex), ...parsed.errors } };
  }
  const result = await updateSetting(ctx.db, ctx.actor, "monitoring", parsed.input, Number(rawVersion));
  return result.ok
    ? { ok: true, message: "result.settings.saved" }
    : { ok: false, error: "error.validation", fieldErrors: remapOverrideErrors(result.fieldErrors, parsed.formIndex) };
}
