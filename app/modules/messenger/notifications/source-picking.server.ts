/**
 * Джерело «picking»: нові оплачені замовлення, готові до комплектації → картка picking_card працівникам складу
 * (фото товарів Shopify, варіант, кількість, комплектація, коробка, коди приміток). Без персональних даних.
 *
 * Заглушка WP0: подій немає. Реалізацію додає пакет комплектації (курсор — як в інших джерел, ключ — order:<id>).
 */
import type { DbOrTx } from "~/db/client.server";
import type { ScanResult, ScanWindow } from "./sources.server";

export async function scanPicking(_db: DbOrTx, _w: ScanWindow): Promise<ScanResult> {
  return { events: [], truncatedAt: null };
}
