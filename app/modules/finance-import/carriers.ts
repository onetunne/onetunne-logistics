/**
 * Етап 6, WP5: перевізники, чиї рахунки можна імпортувати (docs/stage6-design.md §18.5): Нова пошта; у демо — ще
 * тестовий перевізник (вигадані TEST-номери). Nova Global — після договору й документації (поки not_configured).
 */
export const IMPORT_CARRIERS = ["nova_post", "test"] as const;
export type ImportCarrier = (typeof IMPORT_CARRIERS)[number];

export function carrierOptionsFor(mode: "demo" | "production"): ImportCarrier[] {
  return mode === "demo" ? ["nova_post", "test"] : ["nova_post"];
}

export function isKnownImportCarrier(mode: "demo" | "production", code: string): code is ImportCarrier {
  return (carrierOptionsFor(mode) as readonly string[]).includes(code);
}

/**
 * Перевізник майстра імпорту за замовчуванням (огляд S5, R9-42): у демо — тестовий (вигаданий зразок «Приклад CSV / XLSX
 * (демо)» містить лише його TEST-номери; з «Новою поштою» всі рядки були б «Інший перевізник»), у робочому — Нова пошта.
 */
export function defaultImportCarrier(mode: "demo" | "production"): ImportCarrier {
  return mode === "demo" ? "test" : "nova_post";
}
