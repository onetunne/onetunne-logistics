/**
 * Джерело «monitoring»: нові, погіршені й повторні (через інтервал) проблеми контролю доставки → problem_alert власнику
 * (одне зведення на прохід). Без персональних даних: номер замовлення, країна, код, пріоритет, тривалість і поріг.
 *
 * Заглушка WP0: подій немає. Реалізацію додає пакет контролю доставки (modules/monitoring).
 */
import type { DbOrTx } from "~/db/client.server";
import type { ScanResult, ScanWindow } from "./sources.server";

export async function scanMonitoring(_db: DbOrTx, _w: ScanWindow): Promise<ScanResult> {
  return { events: [], truncatedAt: null };
}
