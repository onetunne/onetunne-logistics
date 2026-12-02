/**
 * Етап 7 (S7-1): межа розміру відповіді (SIDEKICK_BUDGETS.responseMaxChars = 8 000 символів JSON; docs/stage7-design.md
 * §2, §5.0 крок 6) і захисна перевірка ключів персональних даних (§8).
 *
 * Межі списків (RESPONSE_LIST_LIMITS) і довжина назв (≤ 80) тримають відповіді в бюджеті; якщо все ж більше —
 * fitToBudget вкорочує ЛИШЕ списки, які мають поруч ознаку `truncated` (і `total` для точної кількості), або списки
 * прикладів (`sample…`): прибирає останні елементи й ставить `truncated: true`. Числа, коди, суми не змінюються ніколи;
 * інші списки (групи з лічильниками, фінансові рядки) і посилання `results` не вкорочуються — тоді результат too_large.
 */
import { PII_KEY_RE } from "~/modules/finance/core/details";

/** Ключ масиву посилань у відповіді інструмента (форма build-app-data.md, catalog.ts). */
export const LINKS_KEY = "results";

/** Довжина JSON-подання (те, що піде в тіло відповіді). */
export function jsonChars(value: unknown): number {
  return JSON.stringify(value).length;
}

interface Trimmable {
  /** Об'єкт-власник списку. */
  owner: Record<string, unknown>;
  key: string;
  list: unknown[];
}

/**
 * Списки, які дозволено вкорочувати: поруч є boolean `truncated`, або назва починається з `sample`. Посилання (`results`
 * — сторінка з тим самим змістом) не вкорочуються ніколи: вони не частина даних і не впливають на `truncated`.
 */
function trimmableLists(value: unknown, out: Trimmable[] = []): Trimmable[] {
  if (Array.isArray(value)) {
    for (const v of value) trimmableLists(v, out);
    return out;
  }
  if (!value || typeof value !== "object") return out;
  const obj = value as Record<string, unknown>;
  for (const [key, v] of Object.entries(obj)) {
    if (Array.isArray(v) && key !== LINKS_KEY && v.length > 0 && (typeof obj.truncated === "boolean" || /^sample/.test(key))) {
      out.push({ owner: obj, key, list: v });
    }
    trimmableLists(v, out);
  }
  return out;
}

export interface BudgetFit<T> {
  output: T;
  chars: number;
  /** true — довелося вкоротити списки. */
  trimmed: boolean;
}

/**
 * Вкладає відповідь у maxChars: спершу як є; інакше по одному прибирає останній елемент найбільшого дозволеного списку
 * (ставлячи `truncated: true` у його власнику, якщо там є така ознака). null — не вкладається (too_large).
 */
export function fitToBudget<T>(output: T, maxChars: number): BudgetFit<T> | null {
  let chars = jsonChars(output);
  if (chars <= maxChars) return { output, chars, trimmed: false };
  const copy = structuredClone(output);
  for (let guard = 0; guard < 10_000; guard++) {
    const lists = trimmableLists(copy);
    if (lists.length === 0) return null;
    let biggest = lists[0]!;
    let biggestSize = jsonChars(biggest.list);
    for (const l of lists.slice(1)) {
      const s = jsonChars(l.list);
      if (s > biggestSize) {
        biggest = l;
        biggestSize = s;
      }
    }
    biggest.list.pop();
    if (typeof biggest.owner.truncated === "boolean") biggest.owner.truncated = true;
    if (typeof biggest.owner.returned === "number") biggest.owner.returned = biggest.list.length;
    chars = jsonChars(copy);
    if (chars <= maxChars) return { output: copy, chars, trimmed: true };
  }
  return null;
}

/**
 * Захисна перевірка (§8): шляхи ключів, схожих на персональні дані (PII_KEY_RE етапу 6). Єдиний дозволений збіг —
 * `name` посилання-ресурсу ({ type: "resource_link", uri, name }) — фіксований англійський підпис сервера.
 */
export function piiKeyViolations(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => piiKeyViolations(v, `${path}[${i}]`));
  if (!value || typeof value !== "object") return [];
  const obj = value as Record<string, unknown>;
  const isResourceLink = obj.type === "resource_link" && typeof obj.uri === "string";
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (PII_KEY_RE.test(k) && !(isResourceLink && k === "name")) out.push(`${path}.${k}`);
    out.push(...piiKeyViolations(v, `${path}.${k}`));
  }
  return out;
}
