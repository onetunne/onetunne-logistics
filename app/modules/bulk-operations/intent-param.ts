/**
 * Етап 7 (інтеграція I-A, запит S7-5 №2): параметр `?intent=` сторінки /bulk/:kind — намір Sidekick, з яким відкрито
 * сторінку (лише для серверного рендеру; на клієнті намір читає useSidekickIntent з `shopify.intents.request`).
 *
 * Офіційна документація (02.12.2026):
 * - build-app-actions.md, «Read the incoming intent»: «The same payload is also appended to the landing URL as an
 *   `?intent=<URL-encoded JSON>` query parameter on the initial page load. Use it only when server-side rendering…»;
 *   payload — поля `action`, `type`, `value`, `data`.
 * - Intents API (app-home/apis/user-interface-and-interactions/intents-api.md), розділ `request`: «Fields declared with
 *   `mapTo: 'query_param'` arrive as separate query parameters on the launch URL (not inside the `intent=` JSON)»;
 *   «The URL `intent=` JSON may include additional internal fields beyond the four documented above… don't rely on them».
 *
 * Тому: поля фільтра (у схемах намірів усі — `mapTo: "query_param"`, файли extensions/<розширення>/<намір>.schema.json)
 * читаються ЛИШЕ з окремих параметрів запиту (bulkFilterFromQuery); `data` з JSON тут не читається. Із JSON — тільки `type` і
 * `action` → намір каталогу INTENTS, чия сторінка — саме ця (/app/bulk/<вид>); інакше намір ігнорується.
 * Безпечно: довжина ≤ INTENT_PARAM_MAX_CHARS, JSON.parse у try/catch, сувора схема (зайві поля відкидаються), будь-що
 * невідоме → null (сторінка працює як без наміру). Підтримується й коротка форма `?intent=<id наміру>`
 * (`invoice_create`) — її використовують E2E і посилання застосунку.
 */
import { z } from "zod";
import { INTENTS, type IntentDefinition } from "~/modules/commands/catalog";
import type { BulkPageKind } from "~/modules/commands/types";

/** Найдовший прийнятний `?intent=` (після декодування URL). Більший — ігнорується без розбору. */
export const INTENT_PARAM_MAX_CHARS = 4096;

/** Поля payload, на які спирається сторінка (решту — value, data, внутрішні поля Shopify — відкинуто). */
const intentPayloadSchema = z.object({
  action: z.string().min(1).max(32),
  type: z.string().min(1).max(100),
});

const INTENT_ID_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** Сторінка наміру каталогу для виду (/app/bulk/<вид>). */
function intentPageFor(kind: BulkPageKind): string {
  return `/app/bulk/${kind}`;
}

/**
 * Намір каталогу з `?intent=` для сторінки виду `kind` або null. Форми: JSON `{ action, type, value, data }`
 * (Shopify) або id наміру каталогу (`invoice_create`). Намір іншої сторінки (інший url каталогу) → null.
 */
export function intentFromParam(raw: string | null, kind: BulkPageKind): IntentDefinition | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > INTENT_PARAM_MAX_CHARS) return null;
  const page = intentPageFor(kind);
  if (INTENT_ID_RE.test(value)) return INTENTS.find((i) => i.id === value && i.url === page) ?? null;
  if (!value.startsWith("{")) return null;
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    return null;
  }
  const parsed = intentPayloadSchema.safeParse(json);
  if (!parsed.success) return null;
  const { type, action } = parsed.data;
  return INTENTS.find((i) => i.type === type && i.action === action && i.url === page) ?? null;
}
