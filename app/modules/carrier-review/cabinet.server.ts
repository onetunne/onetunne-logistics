/**
 * Накладні кабінету Nova Post: прочитати (ЛИШЕ GET), зіставити із замовленнями й зберегти для захисту від дублів.
 *
 * Одна функція для двох викликачів: звірки власника (nova-post-review.server.ts) і захисту createWaybill, який перед
 * створенням справжньої накладної перевіряє, чи немає вже накладної, зробленої поза застосунком. Тому перевірки прав тут
 * немає (сторінки цю функцію не викликають), а з waybill.server.ts нічого не береться напряму: він сам імпортує цей модуль.
 *
 * НІКОЛИ: не створює, не змінює й не видаляє відправлень; не змінює замовлень і не пише в order_external_waybills; з
 * одержувача береться лише країна; тексти clientOrder / customerNumber живуть лише в пам'яті цього виклику (у стан — номери
 * накладних та id наших замовлень, у журнал — кількості).
 */
import { NovaPostClient, NOVA_POST_ENDPOINTS, type FetchLike } from "~/integrations/carriers/nova-post/client.server";
import {
  isInternationalFromUkraine,
  isSentFromUkraine,
  readListedShipmentsPage,
  type ListedShipment,
  type ListedShipmentsPage,
} from "~/integrations/carriers/nova-post/shipment-list";
import { CarrierError } from "~/integrations/carriers/types";
import { getEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import type { ServiceContext } from "~/server/types";
import { loadCabinetState, mergeCabinetState, saveCabinetState, type CabinetMatch } from "./cabinet-state.server";
import { loadMatchContext, normalizedNumbers, readCabinetWindow, type MatchContext } from "./waybill-match.server";
import { identifierTokens, matchWaybillsToOrders, waybillRef, type MatchWaybill, type WaybillMatch } from "./waybill-order-match";

/** Накладних на сторінці: довідник помилок API — «The limit field must not be greater than 100.» (як у пошуку за reference). */
export const CABINET_PAGE_SIZE = 100;
/** Запасний розмір: сервер відхилив 100 (422) — 50 на сторінку він приймає. */
export const CABINET_FALLBACK_PAGE_SIZE = 50;
/** Найбільше сторінок за один раз (до 500 накладних). */
export const CABINET_MAX_PAGES = 5;
/** Старіші накладні не потрібні: замовлення, що ще чекають накладну, новіші. Межа діє, лише якщо список не прочитано весь. */
export const CABINET_WINDOW_DAYS = 120;

/** Помилка читання: відповідь 200, але без списку накладних. «Накладних немає» з неї НЕ випливає. */
export const CABINET_MALFORMED = "malformed_response";

export interface WaybillReviewDeps {
  apiKey?: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

/** Клієнт лише для читання: ключ і адреса — робочі (або з тесту). null — Nova Post не підключено (демо, немає ключа). */
export function cabinetClient(ctx: Pick<ServiceContext, "mode">, deps: WaybillReviewDeps = {}): NovaPostClient | null {
  const env = ctx.mode === "production" ? getEnv() : null;
  const apiKey = deps.apiKey ?? env?.NOVA_POSHTA_API_KEY;
  if (!apiKey) return null;
  return new NovaPostClient({ apiKey, baseUrl: deps.baseUrl ?? env?.NOVA_POSHTA_API_BASE ?? NOVA_POST_ENDPOINTS.ua, fetch: deps.fetch });
}

/** Помилка перевізника коротко: вид і текст клієнта (без секретів). */
export function carrierErrorText(e: unknown): string {
  return e instanceof CarrierError ? `${e.kind}: ${e.message}`.slice(0, 300) : "error";
}

export type CabinetRead =
  | {
      ok: true;
      shipments: ListedShipment[];
      window: { total: number | null; pages: number[]; complete: boolean; coveredSince: string | null };
      /** Ключ — waybillRef(накладна, місце в shipments); видалених накладних тут немає. */
      matches: Map<string, WaybillMatch>;
      context: MatchContext;
    }
  | { ok: false; reason: "not_configured" | "fetch_failed"; status: number | null; error: string };

type PageResult = { ok: true; page: ListedShipmentsPage } | { ok: false; status: number | null; error: string };

export async function readPage(client: NovaPostClient, page: number, limit: number): Promise<PageResult> {
  try {
    // Find Shipments List: `limit` — «Max number of items to return on page.», `page` — «Number of page to return.»
    const res = await client.request<unknown>("GET", "/shipments", undefined, { query: { limit: String(limit), page: String(page) } });
    if (res.status !== 200 || !res.body) return { ok: false, status: res.status, error: (res.errorText ?? "").slice(0, 300) };
    const read = readListedShipmentsPage(res.body);
    return read ? { ok: true, page: read } : { ok: false, status: res.status, error: CABINET_MALFORMED };
  } catch (e) {
    return { ok: false, status: null, error: carrierErrorText(e) };
  }
}

function toMatchWaybill(s: ListedShipment, ref: string): MatchWaybill {
  return {
    ref,
    numbers: [s.number, ...s.parcels.map((p) => p.number)].filter((n): n is string => n !== null),
    clientOrder: s.clientOrder,
    customerNumber: s.customerNumber,
    country: s.recipientCountry,
    createdAt: s.createdAt,
  };
}

/** Читає список (≤ CABINET_MAX_PAGES сторінок), зіставляє із замовленнями й зберігає CabinetState. */
export async function refreshCabinet(ctx: ServiceContext, deps: WaybillReviewDeps = {}): Promise<CabinetRead> {
  const client = cabinetClient(ctx, deps);
  if (!client) return { ok: false, reason: "not_configured", status: null, error: "" };

  // Момент ДО читання: накладної, створеної, поки кабінет відповідав, у прочитаному може не бути.
  const now = ctx.now();
  let pageSize = CABINET_PAGE_SIZE;
  let first = await readPage(client, 1, pageSize);
  if (!first.ok && first.status === 422) {
    pageSize = CABINET_FALLBACK_PAGE_SIZE;
    first = await readPage(client, 1, pageSize);
  }
  if (!first.ok) {
    logger.warn("nova_post.cabinet_failed", { status: first.status ?? "network" });
    return { ok: false, reason: "fetch_failed", status: first.status, error: first.error };
  }
  const firstPage = first.page;
  const window = await readCabinetWindow(
    async (n) => {
      if (n === 1) return firstPage;
      const next = await readPage(client, n, pageSize);
      return next.ok ? next.page : null;
    },
    { since: new Date(now.getTime() - CABINET_WINDOW_DAYS * 86_400_000), pageSize, maxPages: CABINET_MAX_PAGES },
  );

  const shipments = window.items;
  const live = shipments.map((s, i) => ({ s, w: toMatchWaybill(s, waybillRef(s, i)) })).filter((x) => !x.s.deleted);
  const context = await loadMatchContext(ctx.db, live.map((x) => x.w), now);
  // Міжнародні накладні зіставляються окремо від решти: накладні по Україні (інші справи власника, інший лічильник) не повинні
  // впливати на те, чи доведено формат номера замовлення.
  const matches = new Map<string, WaybillMatch>();
  for (const international of [true, false]) {
    const waybills = live.filter((x) => isInternationalFromUkraine(x.s) === international).map((x) => x.w);
    if (waybills.length > 0) for (const [ref, m] of matchWaybillsToOrders({ ...context.input, waybills })) matches.set(ref, m);
  }

  const readAt = now.toISOString();
  const outside = outsideMatches(live, matches, context, readAt);
  const deleted = [...new Set(shipments.filter((s) => s.deleted).flatMap((s) => normalizedNumbers(s.number, ...s.parcels.map((p) => p.number))))];
  // Повний список — це все, що кабінет ПОКАЗУЄ: про накладні, старіші за найдавнішу в ньому, він нічого не каже.
  const coveredSince = window.complete ? oldestCreated(shipments) : window.coveredSince;
  const listed = new Set(live.flatMap((x) => normalizedNumbers(x.s.number)));
  await saveCabinetState(ctx, mergeCabinetState(await loadCabinetState(ctx), { readAt, complete: window.complete, coveredSince, matches: outside, deleted }, listed));
  logger.info("nova_post.cabinet_read", {
    read: shipments.length,
    live: live.length,
    pages: window.pages.length,
    complete: window.complete,
    coveredSince,
    total: firstPage.total,
    lastPage: firstPage.lastPage,
    outside: outside.length,
    certain: outside.filter((m) => m.certain).length,
  });
  return {
    ok: true,
    shipments,
    window: { total: firstPage.total, pages: window.pages, complete: window.complete, coveredSince: window.coveredSince },
    matches,
    context,
  };
}

/** Дата найдавнішої накладної списку (видалені й накладні по Україні теж рахуються); null — список порожній або без дат. */
function oldestCreated(shipments: readonly ListedShipment[]): string | null {
  const times = shipments.map((s) => Date.parse(s.createdAt ?? "")).filter((t) => !Number.isNaN(t));
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
}

/**
 * Чинні накладні, які створив НЕ застосунок, із їхніми замовленнями. Не входять: створені застосунком через API (за номером
 * або власним reference — ними займається сам createWaybill) і надіслані НЕ з України (зворотні — це не відправлення
 * покупцеві). Номер, прив'язаний людиною вручну, входить: його створено в кабінеті чи іншому застосунку. Накладна, про яку
 * незрозуміло, чи її видалено (deletionUnclear), — лише «схожа»: вирішує людина.
 */
function outsideMatches(
  live: readonly { s: ListedShipment; w: MatchWaybill }[],
  matches: ReadonlyMap<string, WaybillMatch>,
  context: MatchContext,
  seenAt: string,
): CabinetMatch[] {
  const out = new Map<string, CabinetMatch>();
  const add = (number: string, orderIds: readonly string[], certain: boolean) => {
    if (orderIds.length > 0) out.set(`${number}|${certain}`, { number, orderIds: [...orderIds], certain, seenAt });
  };
  for (const { s, w } of live) {
    const m = matches.get(w.ref);
    const [number] = normalizedNumbers(s.number);
    if (!m || !number || !isSentFromUkraine(s)) continue;
    const references = [...identifierTokens(w.clientOrder), ...identifierTokens(w.customerNumber)];
    if (normalizedNumbers(...w.numbers).some((n) => context.appMade.numbers.has(n)) || references.some((r) => context.appMade.references.has(r))) continue;
    if (m.kind === "matched") add(number, m.orderIds, !s.deletionUnclear);
    if (m.possible.length > 0) add(number, m.kind === "matched" && s.deletionUnclear ? [...m.orderIds, ...m.possible] : m.possible, false);
  }
  return [...out.values()];
}
