/**
 * Етап 8 (S8-2B): пошук залишків для бота (docs/stage8-design.md §8.3) — назва / SKU / штрихкод / модель / колір.
 *
 * Джерело — той самий listStock, що й сторінка «Склад» (warehouse/stock.server.ts: баланси inventory_balances, лише
 * активні товари, поріг і стан тими самими виразами). Пошук сторінки — один підрядок (ILIKE); бот шукає за КІЛЬКОМА
 * термінами з розбору фраз («чорн… бугел… g4»), тож відбір іде в пам'яті (interpreter/products.ts matchesTerms) серед
 * варіантів, прочитаних сторінками по STOCK_SEARCH_PAGE (не більше STOCK_SEARCH_MAX_ROWS — для великого каталогу
 * відповідь чесно каже, що переглянуто не все). listStock дозволів не перевіряє — тут requirePermission першим.
 */
import { requirePermission } from "~/domain/permissions";
import { listStock, type StockRow } from "~/modules/warehouse/stock.server";
import type { ServiceContext } from "~/server/types";
import { haystackWords, matchesTerms } from "../interpreter/products";

export const STOCK_SEARCH_PAGE = 500;
export const STOCK_SEARCH_MAX_ROWS = 2000;

export interface StockSearchResult {
  rows: StockRow[];
  /** Скільки варіантів переглянуто. */
  scanned: number;
  /** Переглянуто весь каталог (інакше — лише перші STOCK_SEARCH_MAX_ROWS). */
  complete: boolean;
}

/** Слова варіанта для збігу (товар, варіант, SKU, штрихкод, модель, колір). */
export function rowWords(r: Pick<StockRow, "productTitle" | "variantTitle" | "sku" | "barcode" | "model" | "color">): string[] {
  return haystackWords([r.productTitle, r.variantTitle, r.sku, r.barcode, r.model, r.color]);
}

/** Варіанти, що відповідають УСІМ термінам; точний SKU / штрихкод — першими, далі — як у переліку сторінки (за товаром). */
export async function searchStock(ctx: ServiceContext, terms: readonly string[]): Promise<StockSearchResult> {
  requirePermission(ctx.actor, "warehouse.view");
  const matched: StockRow[] = [];
  let scanned = 0;
  let total = 0;
  for (let offset = 0; offset < STOCK_SEARCH_MAX_ROWS; offset += STOCK_SEARCH_PAGE) {
    const page = await listStock(ctx.db, {}, { sort: "product", limit: STOCK_SEARCH_PAGE, offset });
    total = page.total;
    for (const r of page.rows) if (matchesTerms(terms, rowWords(r))) matched.push(r);
    scanned += page.rows.length;
    if (page.rows.length < STOCK_SEARCH_PAGE || scanned >= total) break;
  }
  const exact = (r: StockRow) => terms.some((t) => t === (r.sku ?? "").toLowerCase() || t === (r.barcode ?? "").toLowerCase());
  const rows = [...matched.filter(exact), ...matched.filter((r) => !exact(r))];
  return { rows, scanned, complete: scanned >= total };
}

/** Один варіант за id (для кроків нової партії й приймання); null — немає. */
export async function stockRowByVariant(ctx: ServiceContext, variantId: string): Promise<StockRow | null> {
  requirePermission(ctx.actor, "warehouse.view");
  const { rows } = await listStock(ctx.db, { variantIds: [variantId], includeInactive: true }, { limit: 1 });
  return rows[0] ?? null;
}
