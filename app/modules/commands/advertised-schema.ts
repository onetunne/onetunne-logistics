/**
 * Схеми входу, які ОГОЛОШУЮТЬСЯ Sidekick (tools.json і *.schema.json розширень), — стиснення під обмеження Shopify.
 *
 * Обмеження знайдено при `shopify app deploy` (у документації Sidekick їх немає, 2026-12-04):
 *   «tool at index 0 inputSchema size (2 KB) exceeds the 1 KB limit»,
 *   «File 'packing_slip_create.schema.json' size (3 KB) exceeds the 2 KB limit».
 * Як саме Shopify рахує байти inputSchema, не задокументовано; розміри в повідомленнях збігаються з мінімізованим JSON
 * (округлення вгору: 2067 Б → «3 KB», 1641 Б → «2 KB»); deploy з inputSchema 938 Б мінімізовано (1481 Б
 * відформатовано) пройшов — отже, рахується мінімізований. Межі — з запасом: мінімізований JSON ≤ 1000 байтів для
 * inputSchema інструмента; файл наміру генератор пише мінімізованим, і весь файл ≤ 2000 байтів.
 *
 * Сервер і далі перевіряє вхід ПОВНОЮ zod-схемою каталогу (`.strict()`, шаблони, переліки) — стискається лише
 * оголошення для моделі. Кроки — по черзі й лише поки схема не вміщується (малі схеми лишаються точними):
 *   1) прибрати шум: `additionalProperties: false`, `minItems: 1`, `minLength: 1`;
 *   2) шаблон дати → підказка «YYYY-MM-DD» в описі;
 *   3) прибрати інші `pattern` (формат пояснює опис; сервер усе одно перевіряє);
 *   3а) прибрати опис елемента масиву, коли масив має власний опис, і `maxLength` рядків;
 *   3б) прибрати `minItems`/`maxItems`/`minimum`/`maximum`;
 *   4) прибрати `type: "string"` поруч із переліком рядків;
 *   5) не оголошувати необов'язкові поля з `CommandTool.sidekickOmittable` (по черзі; сервер їх і далі приймає).
 * Не вмістилося й після цього — помилка генератора (тест tests/stage7/extensions).
 *
 * Чистий модуль без залежностей (імпортується каталогом, який читають і клієнтські сторінки).
 */

export const SIDEKICK_SCHEMA_LIMITS = {
  /** inputSchema одного інструмента, мінімізований JSON, байти. Shopify: «1 KB limit». */
  toolInputSchemaMaxBytes: 1000,
  /** Файл схеми наміру (`<намір>.schema.json`) як записаний (мінімізований JSON + \n), байти. Shopify: «2 KB limit». */
  intentSchemaFileMaxBytes: 2000,
} as const;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const DATE_PATTERN = "^\\d{4}-\\d{2}-\\d{2}$";
const encoder = new TextEncoder();

/** Байти мінімізованого JSON. */
export function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

/** Вміст файлу схеми наміру (мінімізований JSON + \n) — так генератор і пише, і міряє. */
export const compactJsonFile = (value: unknown): string => `${JSON.stringify(value)}\n`;

const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Обхід усіх об'єктів-вузлів схеми (глибина спершу, порядок ключів — стабільний). */
function nodes(root: Json, out: JsonObject[] = []): JsonObject[] {
  if (Array.isArray(root)) for (const v of root) nodes(v, out);
  else if (isObject(root)) {
    out.push(root);
    for (const v of Object.values(root)) nodes(v, out);
  }
  return out;
}

function appendDescription(node: JsonObject, text: string): void {
  const current = typeof node.description === "string" ? node.description.trim() : "";
  if (current.includes(text)) return;
  node.description = current ? `${current}${/[.!?)]$/.test(current) ? "" : "."} ${text}` : text;
}

const STEPS: ReadonlyArray<(all: JsonObject[]) => void> = [
  (all) => {
    for (const n of all) {
      if (n.additionalProperties === false) delete n.additionalProperties;
      if (n.minItems === 1) delete n.minItems;
      if (n.minLength === 1) delete n.minLength;
    }
  },
  (all) => {
    for (const n of all) {
      if (n.pattern !== DATE_PATTERN) continue;
      delete n.pattern;
      if (!(typeof n.description === "string" && n.description.includes("YYYY-MM-DD"))) appendDescription(n, "Date YYYY-MM-DD.");
    }
  },
  (all) => {
    for (const n of all) if (typeof n.pattern === "string") delete n.pattern;
  },
  (all) => {
    // Опис елемента масиву, коли сам масив уже має опис; межа довжини рядка (сервер перевіряє).
    for (const n of all) {
      if (n.type === "array" && typeof n.description === "string" && isObject(n.items)) delete n.items.description;
      if (n.type === "string" && typeof n.maxLength === "number") delete n.maxLength;
    }
  },
  (all) => {
    // Числові межі й межі кількості (сервер перевіряє; перевищення → помилка валідації).
    for (const n of all) for (const k of ["minItems", "maxItems", "minimum", "maximum"]) delete n[k];
  },
  (all) => {
    // `type: "string"` поруч із переліком рядків (перелік і так задає тип).
    for (const n of all) if (n.type === "string" && Array.isArray(n.enum) && n.enum.every((v) => typeof v === "string")) delete n.type;
  },
];

/**
 * Стиснути копію `schema`, доки `measure(копія) ≤ maxBytes`. `measure` — розмір того, що Shopify отримає (сама схема
 * або весь файл, у який її вкладено). Повертає стиснуту копію; оригінал не змінюється.
 */
export function compactSchemaToFit<T>(
  schema: T,
  measure: (compacted: T) => number,
  maxBytes: number,
  where: string,
  omittable: readonly string[] = [],
): T {
  const out = clone(schema);
  if (measure(out) <= maxBytes) return out;
  for (const step of STEPS) {
    step(nodes(out as Json));
    if (measure(out) <= maxBytes) return out;
  }
  // Крок 5: необов'язкові поля, які каталог дозволяє не оголошувати (CommandTool.sidekickOmittable), — по черзі.
  for (const field of omittable) {
    const parts = field.split(".");
    const key = parts.pop()!;
    let parent: Json = out as Json;
    for (const p of parts) parent = isObject(parent) && isObject(parent.properties) ? (parent.properties[p] ?? null) : null;
    const props = isObject(parent) && isObject(parent.properties) ? parent.properties : null;
    const required = isObject(parent) && Array.isArray(parent.required) ? parent.required : [];
    if (!props || !(key in props) || required.includes(key)) throw new Error(`${where}: omittable field ${field} is not an optional input field`);
    delete props[key];
    if (measure(out) <= maxBytes) return out;
  }
  throw new Error(`${where}: advertised schema is ${measure(out)} bytes even compacted (limit ${maxBytes}); shorten descriptions in the catalog`);
}

/** inputSchema інструмента для tools.json (вміщується в SIDEKICK_SCHEMA_LIMITS.toolInputSchemaMaxBytes). */
export function advertisedToolInputSchema(
  jsonSchema: Record<string, unknown>,
  toolName: string,
  omittable: readonly string[] = [],
): Record<string, unknown> {
  return compactSchemaToFit(jsonSchema, jsonBytes, SIDEKICK_SCHEMA_LIMITS.toolInputSchemaMaxBytes, `tool ${toolName}`, omittable);
}
