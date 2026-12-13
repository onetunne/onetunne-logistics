/**
 * Відділення відправника Nova Post з довідника (власник, «Налаштування → Відправник»).
 *
 * Чому окремо від текстового поля: у накладну Nova Post радить передавати `sender.divisionId` = `items[].id` довідника
 * GET /divisions. Текст на кшталт «Відділення №5» перевізник не розпізнає. Тому власник знаходить населений пункт,
 * вибирає відділення зі списку, а сервер ЩЕ РАЗ читає довідник і зберігає дані з відповіді Nova Post (не з форми).
 *
 * Лише читання довідників Nova Post; нічого не створюється. Демо — вигаданий довідник без звернень до Nova Post.
 * Без ключа NOVA_POSHTA_API_KEY у робочому режимі — `not_configured`.
 */
import { requirePermission } from "~/domain/permissions";
import { getEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import { CarrierError } from "~/integrations/carriers/types";
import { NOVA_POST_ENDPOINTS, NovaPostClient, type FetchLike } from "~/integrations/carriers/nova-post/client.server";
import {
  demoDivisions,
  demoSettlements,
  normalizeSettlementQuery,
  sortDivisions,
  type NovaPostDivision,
  type NovaPostSettlement,
} from "~/integrations/carriers/nova-post/directory";
import { listSettlementDivisions, searchSettlements } from "~/integrations/carriers/nova-post/directory.server";
import type { SenderDivision } from "~/modules/settings/schema";
import { loadSettings, updateSetting, type UpdateSettingResult } from "~/modules/settings/settings.server";
import type { ServiceContext } from "~/server/types";

export type DirectoryFailure = "not_configured" | "auth" | "unavailable" | "rejected" | "invalid_query" | "not_found";

export type SettlementSearchResult =
  | { ok: true; demo: boolean; query: string; items: NovaPostSettlement[] }
  | { ok: false; reason: DirectoryFailure };

export type DivisionListResult =
  | { ok: true; demo: boolean; settlementId: number; items: NovaPostDivision[] }
  | { ok: false; reason: DirectoryFailure };

export type SaveDivisionResult =
  | { ok: true; division: SenderDivision }
  | { ok: false; reason: DirectoryFailure }
  | { ok: false; reason: "validation"; fieldErrors: Record<string, string> };

export interface DirectoryDeps {
  apiKey?: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

type Source = { kind: "demo" } | { kind: "live"; client: NovaPostClient };

/** Демо (без явного ключа) — вигаданий довідник; робочий режим — справжній довідник за ключем; без ключа — null. */
function directorySource(ctx: ServiceContext, deps: DirectoryDeps): Source | null {
  if (ctx.mode !== "production" && !deps.apiKey) return { kind: "demo" };
  const env = ctx.mode === "production" ? getEnv() : null;
  const apiKey = deps.apiKey ?? env?.NOVA_POSHTA_API_KEY;
  if (!apiKey) return null;
  return {
    kind: "live",
    client: new NovaPostClient({ apiKey, baseUrl: deps.baseUrl ?? env?.NOVA_POSHTA_API_BASE ?? NOVA_POST_ENDPOINTS.ua, fetch: deps.fetch }),
  };
}

function failureOf(e: unknown): DirectoryFailure {
  if (e instanceof CarrierError) {
    if (e.kind === "auth") return "auth";
    if (e.kind === "rejected") return "rejected";
    return "unavailable";
  }
  return "unavailable";
}

/** Мова назв довідника: мова інтерфейсу (якщо відома з запиту), інакше українська. */
const languageOf = (ctx: ServiceContext & { locale?: string }) => (ctx.locale === "en" ? "en" : "uk");

async function shipperCountry(ctx: ServiceContext): Promise<string> {
  const { values } = await loadSettings(ctx.db);
  return (values.shipper.countryCode || "UA").toUpperCase();
}

/** Пошук населеного пункту країни відправника (мінімум 2 символи). */
export async function searchSenderSettlements(ctx: ServiceContext, rawQuery: string, deps: DirectoryDeps = {}): Promise<SettlementSearchResult> {
  requirePermission(ctx.actor, "settings.manage");
  const query = normalizeSettlementQuery(rawQuery);
  if (!query) return { ok: false, reason: "invalid_query" };
  const source = directorySource(ctx, deps);
  if (!source) return { ok: false, reason: "not_configured" };
  if (source.kind === "demo") return { ok: true, demo: true, query, items: demoSettlements(query) };
  try {
    const items = await searchSettlements(source.client, query, await shipperCountry(ctx), { language: languageOf(ctx) });
    logger.info("nova_post.directory", { action: "settlements", count: items.length });
    return { ok: true, demo: false, query, items };
  } catch (e) {
    const reason = failureOf(e);
    logger.warn("nova_post.directory_failed", { action: "settlements", reason, error: e });
    return { ok: false, reason };
  }
}

async function divisionsOf(ctx: ServiceContext, source: Source, settlementId: number): Promise<NovaPostDivision[]> {
  if (source.kind === "demo") return demoDivisions(settlementId);
  return listSettlementDivisions(source.client, settlementId, await shipperCountry(ctx), { language: languageOf(ctx) });
}

/** Робочі відділення населеного пункту (з яких можна відправляти), відсортовані за номером. */
export async function listSenderDivisions(ctx: ServiceContext, settlementId: number, deps: DirectoryDeps = {}): Promise<DivisionListResult> {
  requirePermission(ctx.actor, "settings.manage");
  if (!Number.isInteger(settlementId) || settlementId < 1) return { ok: false, reason: "invalid_query" };
  const source = directorySource(ctx, deps);
  if (!source) return { ok: false, reason: "not_configured" };
  try {
    const items = sortDivisions(await divisionsOf(ctx, source, settlementId));
    if (source.kind === "live") logger.info("nova_post.directory", { action: "divisions", count: items.length });
    return { ok: true, demo: source.kind === "demo", settlementId, items };
  } catch (e) {
    const reason = failureOf(e);
    logger.warn("nova_post.directory_failed", { action: "divisions", reason, error: e });
    return { ok: false, reason };
  }
}

/**
 * Зберегти вибране відділення: сервер повторно читає довідник населеного пункту й бере дані відділення з відповіді
 * Nova Post (форма надсилає лише два числа). Оптимістичне блокування — версія розділу «Відправник».
 */
export async function saveSenderDivision(
  ctx: ServiceContext,
  input: { settlementId: number; divisionId: number; expectedVersion: number },
  deps: DirectoryDeps = {},
): Promise<SaveDivisionResult> {
  requirePermission(ctx.actor, "settings.manage");
  if (!Number.isInteger(input.settlementId) || input.settlementId < 1 || !Number.isInteger(input.divisionId) || input.divisionId < 1) {
    return { ok: false, reason: "invalid_query" };
  }
  const source = directorySource(ctx, deps);
  if (!source) return { ok: false, reason: "not_configured" };
  let found: NovaPostDivision | undefined;
  try {
    found = (await divisionsOf(ctx, source, input.settlementId)).find((d) => d.id === input.divisionId);
  } catch (e) {
    const reason = failureOf(e);
    logger.warn("nova_post.directory_failed", { action: "save_division", reason, error: e });
    return { ok: false, reason };
  }
  if (!found) return { ok: false, reason: "not_found" };
  const { values } = await loadSettings(ctx.db);
  const country = (values.shipper.countryCode || "UA").toUpperCase();
  const division: SenderDivision = {
    id: found.id,
    number: found.number.slice(0, 64),
    name: found.name.slice(0, 255),
    address: found.address.slice(0, 255),
    settlement: found.settlement.slice(0, 160),
    settlementId: found.settlementId ?? input.settlementId,
    countryCode: found.countryCode || country,
    category: found.category.slice(0, 32),
    maxWeightGrams: found.maxWeightGrams,
    selectedAt: ctx.now().toISOString(),
  };
  const result = await updateSetting(ctx.db, ctx.actor, "shipper", { ...values.shipper, senderDivision: division }, input.expectedVersion);
  // Конфлікт версій updateSetting кидає винятком (сторінка показує «error.conflict»); тут — лише помилки перевірки.
  if (!result.ok) return { ok: false, reason: "validation", fieldErrors: result.fieldErrors };
  logger.info("nova_post.sender_division_saved", { divisionId: division.id, demo: source.kind === "demo" });
  return { ok: true, division };
}

/** Прибрати вибране відділення (накладна знову братиме адресу відправника або номер у форматі Nova Post). */
export async function clearSenderDivision(ctx: ServiceContext, expectedVersion: number): Promise<UpdateSettingResult<"shipper">> {
  requirePermission(ctx.actor, "settings.manage");
  const { values } = await loadSettings(ctx.db);
  return updateSetting(ctx.db, ctx.actor, "shipper", { ...values.shipper, senderDivision: null }, expectedVersion);
}
