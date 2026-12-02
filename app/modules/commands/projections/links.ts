/**
 * Етап 7 (S7-1; форма посилань — інтеграційний раунд I-B за build-app-data.md): посилання в масиві `results` відповіді
 * інструмента даних (docs/stage7-design.md §6):
 * - `appLink(path)` → `{ url: "app://app/<шлях>" }` — сторінка застосунку з тим самим змістом (форма «embedded app
 *   links» документації: лише поле url, без type/name/mimeType);
 * - `shipmentLink(id, orderNumber)` → `{ type: "resource_link", uri: "gid://onetunne/Shipment/<uuid>", name, mimeType:
 *   "application/shipment" }` — ланцюжок «дані → намір» (mimeType = тип наміру shipment_edit; Sidekick підставляє
 *   останній сегмент gid у `{id}` адреси наміру). Підпис — фіксований англійський текст + номер замовлення магазину.
 * Параметри запиту — лише коди, дати, номери замовлень, SKU/номери партій магазину; ключі — з наявних сторінок.
 */
import { appGid, appLinkUrl, RESOURCE_LINK_TYPES, type AppPageLink, type ResourceLink } from "../catalog";

type QueryValue = string | number | boolean | null | undefined;

/** Шлях + рядок запиту (порожні значення пропускаються; кома не кодується — як bulkFilterToQuery). */
export function pathWithQuery(path: string, params: Record<string, QueryValue> = {}): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === "" || v === false) continue;
    p.set(k, v === true ? "1" : String(v));
  }
  const q = p.toString().replace(/%2C/gi, ",");
  return q ? `${path}?${q}` : path;
}

/** Посилання на сторінку застосунку (path від кореня застосунку, без /app): `{ url: "app://app/…" }`. */
export function appLink(path: string): AppPageLink {
  return { url: appLinkUrl(path) };
}

/** Посилання-ресурс на накладну (gid + mimeType наміру `application/shipment`) для дії «змінити накладну». */
export function shipmentLink(shipmentId: string, orderNumber: string): ResourceLink {
  return {
    type: "resource_link",
    uri: appGid("Shipment", shipmentId),
    name: `Waybill of order ${orderNumber}`.slice(0, 80),
    mimeType: RESOURCE_LINK_TYPES.Shipment,
  };
}
