/**
 * Пам'ять коробок для нестандартного складу (рішення власника 31.12.2026): людина один раз обирає коробку для складу, якого не
 * знає правило, — наступне замовлення з ТИМ САМИМ складом отримує її автоматично. Чистий модуль; збереження — box-memory.server.ts.
 */
import { effectiveLineQuantity } from "~/modules/inventory/quantities";
import type { ParcelLine } from "./parcel";

/** Склад → id коробки (packaging_materials.id). */
export type BoxMemory = ReadonlyMap<string, string>;
export const NO_BOX_MEMORY: BoxMemory = new Map();

/** Більше різних товарів — замовлення надто особливе, щоб повторитися. */
export const BOX_MEMORY_MAX_GOODS = 20;

export interface MemoryLine extends ParcelLine {
  variant: (NonNullable<ParcelLine["variant"]> & { productId?: string }) | null;
}

/**
 * Відбиток складу: товар, вага одиниці й кількість. Колір і модель не важливі, доки вага та сама (набори одного товару з різним
 * наповненням мають різну вагу). null — складу не впізнати: позиція без товару застосунку або забагато різних товарів.
 */
export function compositionKey(items: readonly MemoryLine[]): string | null {
  const units = new Map<string, number>();
  for (const item of items) {
    const quantity = effectiveLineQuantity(item);
    if (quantity <= 0) continue;
    if (!item.variant?.productId) return null;
    const goods = `${item.variant.productId}:${item.variant.weightGrams ?? "-"}`;
    units.set(goods, (units.get(goods) ?? 0) + quantity);
  }
  if (units.size === 0 || units.size > BOX_MEMORY_MAX_GOODS) return null;
  return [...units].map(([goods, n]) => `${goods}x${n}`).sort().join("|");
}
