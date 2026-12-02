/**
 * Етап 7 (S7-0, далі — S7-3): відбиток списку елементів масової операції (docs/stage7-design.md §7.3).
 * id замовлень → нижній регістр → без повторів → сортування за абеткою (кодові одиниці) → з'єднання "\n" → SHA-256
 * (UTF-8) → 64 шістнадцяткові символи. Той самий відбиток показує сторінка перегляду, надсилає форма підтвердження
 * і перевіряє сервер (bulk_operations.ids_sha256): інший актор, інший набір або підмінений список — відмова.
 */
import { createHash } from "node:crypto";

export function bulkIdsSha256(orderIds: readonly string[]): string {
  const ids = [...new Set(orderIds.map((id) => id.toLowerCase()))].sort();
  return createHash("sha256").update(ids.join("\n"), "utf8").digest("hex");
}
