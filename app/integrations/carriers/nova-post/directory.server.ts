/**
 * Запити до довідників Nova Post (лише читання): GET /settlements (пошук населеного пункту) і GET /divisions
 * (відділення населеного пункту). Нічого не створюється й не змінюється. Параметри — лише документовані:
 * settlements — textSearch, countryCodes[], limit, page; divisions — countryCodes[], settlementIds[],
 * divisionCategories[], prohibitedSending, limit, page, заголовок Accept-language.
 */
import { CarrierError } from "../types";
import type { NovaPostClient } from "./client.server";
import {
  DIVISIONS_MAX_PAGES,
  DIVISIONS_PAGE_SIZE,
  SENDER_DIVISION_CATEGORIES,
  SETTLEMENT_RESULTS_LIMIT,
  parseDivisions,
  parseSettlements,
  type NovaPostDivision,
  type NovaPostSettlement,
} from "./directory";
import { NOVA_POST_CODE, parseNovaPostErrors, summarizeErrorDetails } from "./mapping";

export interface DirectoryCallOptions {
  /** Мова назв (uk | en). */
  language?: string;
  signal?: AbortSignal;
}

function failure(action: string, res: { status: number; errorBody: unknown; errorText: string | null }): CarrierError {
  const details = parseNovaPostErrors(res.errorBody, res.errorText);
  const text = summarizeErrorDetails(details);
  const message = `Nova Post ${action} failed (${res.status})${text ? `: ${text}` : ""}`;
  if (res.status === 401 || res.status === 403) return new CarrierError("auth", NOVA_POST_CODE, message, details);
  if (res.status === 429 || res.status >= 500 || res.status < 400) return new CarrierError("unavailable", NOVA_POST_CODE, message, details);
  return new CarrierError("rejected", NOVA_POST_CODE, message, details);
}

/**
 * Пошук населеного пункту. У специфікації переліку `countryCodes[]` методу /settlements помилково наведено коди мов,
 * тому спершу запит із країною, а при 422 (параметр не прийнято) — без неї; країна все одно фільтрується за
 * `items[].country.code`.
 */
export async function searchSettlements(
  client: NovaPostClient,
  query: string,
  countryCode: string,
  opts: DirectoryCallOptions = {},
): Promise<NovaPostSettlement[]> {
  const base = { textSearch: query, limit: SETTLEMENT_RESULTS_LIMIT, page: 1 };
  const call = (withCountry: boolean) =>
    client.request<unknown>("GET", "/settlements", undefined, {
      query: withCountry ? { ...base, "countryCodes[]": [countryCode] } : base,
      signal: opts.signal,
      acceptLanguage: opts.language,
    });
  let res = await call(true);
  if (res.status === 422) res = await call(false);
  if (res.status !== 200) throw failure("settlement search", res);
  return parseSettlements(res.body, countryCode);
}

/** Робочі відділення населеного пункту, з яких можна відправляти (сторінки до DIVISIONS_MAX_PAGES). */
export async function listSettlementDivisions(
  client: NovaPostClient,
  settlementId: number,
  countryCode: string,
  opts: DirectoryCallOptions = {},
): Promise<NovaPostDivision[]> {
  const out: NovaPostDivision[] = [];
  const seen = new Set<number>();
  for (let page = 1; page <= DIVISIONS_MAX_PAGES; page++) {
    const res = await client.request<unknown>("GET", "/divisions", undefined, {
      query: {
        "countryCodes[]": [countryCode],
        "settlementIds[]": [settlementId],
        "divisionCategories[]": [...SENDER_DIVISION_CATEGORIES],
        prohibitedSending: false,
        limit: DIVISIONS_PAGE_SIZE,
        page,
      },
      signal: opts.signal,
      acceptLanguage: opts.language,
    });
    if (res.status !== 200) throw failure("division list", res);
    const { items, lastPage } = parseDivisions(res.body);
    for (const d of items) {
      // Довідник фільтрує за settlementIds[]; рядок іншого населеного пункту чи країни не показуємо.
      if (seen.has(d.id) || (d.settlementId !== null && d.settlementId !== settlementId)) continue;
      if (d.countryCode && d.countryCode !== countryCode) continue;
      seen.add(d.id);
      out.push(d);
    }
    if (items.length === 0 || lastPage === null || page >= lastPage) break;
  }
  return out;
}
