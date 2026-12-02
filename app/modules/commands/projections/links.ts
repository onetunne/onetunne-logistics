/**
 * Етап 7 (S7-1): посилання-ресурси у відповідях інструментів (docs/stage7-design.md §6): `app:/app/<шлях>` на сторінку
 * застосунку з тим самим змістом або `gid://onetunne/<Тип>/<uuid>` для ланцюжка «дані → намір» (mimeType = тип наміру).
 * Підпис (`name`) — фіксований англійський текст сервера (ASCII), ніколи не дані покупця. Параметри запиту — лише коди,
 * дати, номери замовлень, SKU/номери партій магазину; ключі — з наявних сторінок.
 */
import { appGid, appLinkUri, type ResourceLink } from "../catalog";
import type { IntentType } from "../types";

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

/** Посилання на сторінку застосунку (path від кореня застосунку, без /app). */
export function appLink(path: string, name: string, mimeType?: IntentType): ResourceLink {
  return { type: "resource_link", uri: appLinkUri(path), name, ...(mimeType ? { mimeType } : {}) };
}

/** Посилання-ресурс за gid (ланцюжок дані → намір). */
export function gidLink(type: "Order" | "Shipment" | "BulkOperation", id: string, name: string, mimeType?: IntentType): ResourceLink {
  return { type: "resource_link", uri: appGid(type, id), name, ...(mimeType ? { mimeType } : {}) };
}
