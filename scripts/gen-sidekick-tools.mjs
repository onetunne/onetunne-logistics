#!/usr/bin/env node
/**
 * Етап 7 (S7-5): генератор файлів розширень Sidekick з каталогу команд `app/modules/commands/catalog.ts`
 * (docs/stage7-design.md §5, §6; docs/sidekick-readiness.md). Каталог — ЄДИНЕ джерело: назви, описи й схеми входу
 * інструментів, типи/дії/адреси намірів. Вручну ці файли не редагуються.
 *
 * Що генерується (лише ці файли; shopify.extension.toml і instructions.md пишуться вручну, бо Shopify CLI дописує в
 * toml `uid` після першого `shopify app dev` / `deploy` і перегенерація його б загубила):
 *  - extensions/ot-sidekick-data/tools.json         — інструменти даних (kind "data", канал sidekick; ціль
 *                                                      admin.app.tools.data), формат build-app-data.md:
 *                                                      [{ "$schema": …/tool.json, name, description, inputSchema }];
 *  - extensions/ot-sidekick-data/src/tool-names.ts  — ті самі назви для src/index.ts (без zod і без імпорту app/);
 *  - extensions/<розширення дії>/tools.json         — підготовчі інструменти (kind "action") сторінки наміру;
 *  - extensions/<розширення дії>/<намір>.schema.json — схема наміру (build-app-actions.md): "$schema" …/intent.json,
 *    `inputSchema` з `$ref` на канонічний тип Shopify + поля фільтра з `mapTo: "query_param"` і `fieldName` = ключ
 *    рядка запиту сторінки (BULK_FILTER_QUERY_KEYS); заповнювач `{id}` адреси — верхнє `value` з `mapTo: "param"`.
 *    `required` НІДЕ немає (Shopify відхиляє схему наміру з required).
 *
 * Розширення дій — по одному `admin_link` на адресу (у документації Shopify кожне admin_link має одну ціль з однією
 * `url`; кілька намірів однієї адреси — масив [[extensions.targeting.intents]]). Підготовчий інструмент оголошується
 * один раз — у першому розширенні, сторінка якого його реєструє (дублікати назв між розширеннями не задокументовані).
 *
 * Використання:
 *   npm run sidekick:tools              — записати файли (і прибрати застарілі *.schema.json у каталогах дій);
 *   npm run sidekick:tools -- --check   — лише порівняти з файлами в репозиторії (код виходу 1, якщо відрізняються);
 *   … --out <каталог>                   — записати в інший корінь (для перевірок).
 * Каталог (TypeScript з відносними імпортами без розширень) збирається esbuild у пам'яті разом із zod і
 * завантажується як data:-модуль — без тимчасових файлів і без імпорту сервера/бази.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CATALOG_ENTRY = "app/modules/commands/catalog.ts";

/** Мета-схеми Shopify (build-app-data.md, build-app-actions.md). */
export const TOOL_SCHEMA_URL = "https://extensions.shopifycdn.com/shopifycloud/schemas/v1/tool.json";
export const INTENT_SCHEMA_URL = "https://extensions.shopifycdn.com/shopifycloud/schemas/v1/intent.json";
/** Канонічна схема типу наміру, напр. application/shipment → …/v1/application/shipment.json. */
export const intentTypeSchemaUrl = (type) => `https://extensions.shopifycdn.com/shopifycloud/schemas/v1/${type}.json`;

export const DATA_EXTENSION_DIR = "ot-sidekick-data";
/**
 * Адреса наміру → каталог розширення дії (admin_link). Нова адреса в INTENTS без рядка тут — помилка генератора
 * (не створюємо розширень мовчки).
 */
export const ACTION_EXTENSION_DIRS = {
  "/app/bulk/waybills.create": "ot-sidekick-actions",
  "/app/sidekick/shipment/{id}": "ot-sidekick-shipment",
  "/app/bulk/documents.print": "ot-sidekick-documents",
};

const GENERATED_HEADER =
  "// Згенеровано scripts/gen-sidekick-tools.mjs з app/modules/commands/catalog.ts — не редагувати вручну (npm run sidekick:tools).";

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** Прибрати `required` на будь-якій глибині (схеми намірів; Shopify: «inputSchema must not have required fields»). */
function withoutRequired(node) {
  if (Array.isArray(node)) return node.map(withoutRequired);
  if (!node || typeof node !== "object") return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) if (k !== "required") out[k] = withoutRequired(v);
  return out;
}

/** Схема значення наміру (z.object) → { value?, properties } для intent.json. */
function intentSchema(catalog, intent) {
  const placeholders = [...intent.url.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]);
  const valueJson = catalog.toolJsonSchema(intent.value, "input");
  const props = valueJson.properties ?? {};
  let value;
  const properties = {};
  for (const [key, raw] of Object.entries(props)) {
    const prop = withoutRequired(raw);
    if (placeholders.includes(key)) {
      if (key !== "id") throw new Error(`intent ${intent.id}: placeholder {${key}} is not supported (only {id})`);
      value = {
        ...prop,
        description:
          prop.description ??
          "GID of the ONE TUNNE resource, e.g. gid://onetunne/Shipment/<uuid> from ot_order_status; its last segment is put into the page address.",
        mapTo: "param",
        fieldName: key,
      };
      continue;
    }
    const fieldName = catalog.BULK_FILTER_QUERY_KEYS[key];
    if (!fieldName) throw new Error(`intent ${intent.id}: field ${key} has no query key in BULK_FILTER_QUERY_KEYS`);
    properties[key] = { ...prop, mapTo: "query_param", fieldName };
  }
  for (const p of placeholders) if (!value || value.fieldName !== p) throw new Error(`intent ${intent.id}: placeholder {${p}} is not mapped`);
  const build = (props) => ({
    $schema: INTENT_SCHEMA_URL,
    ...(value ? { value } : {}),
    inputSchema: {
      $ref: intentTypeSchemaUrl(intent.type),
      type: "object",
      description: intent.description,
      properties: props,
    },
  });
  // Shopify: файл схеми наміру ≤ 2 KB — стискаються лише поля фільтра (app/modules/commands/advertised-schema.ts).
  const compacted = catalog.compactSchemaToFit(
    properties,
    (p) => Buffer.byteLength(catalog.compactJsonFile(build(p))),
    catalog.SIDEKICK_SCHEMA_LIMITS.intentSchemaFileMaxBytes,
    `intent ${intent.id}`,
  );
  return build(compacted);
}

function toolEntry(catalog, tool) {
  return {
    $schema: TOOL_SCHEMA_URL,
    name: tool.name,
    description: tool.description,
    // Shopify: inputSchema ≤ 1 KB — оголошення стискається; сервер перевіряє повною zod-схемою каталогу.
    inputSchema: catalog.advertisedToolInputSchema(catalog.toolJsonSchema(tool.input, "input"), tool.name, tool.sidekickOmittable ?? []),
  };
}

/**
 * Усі згенеровані файли: Map<шлях від кореня репозиторію (з «/»), вміст>. Чиста функція від модуля каталогу.
 */
export function buildSidekickFiles(catalog) {
  const files = new Map();
  const sidekickData = catalog.toolsForChannel("sidekick", "data");
  files.set(`extensions/${DATA_EXTENSION_DIR}/tools.json`, json(sidekickData.map((t) => toolEntry(catalog, t))));
  files.set(
    `extensions/${DATA_EXTENSION_DIR}/src/tool-names.ts`,
    [
      GENERATED_HEADER,
      "/** Назви інструментів даних (= tools.json цього розширення); src/index.ts реєструє кожну. */",
      "export const DATA_TOOL_NAMES = [",
      ...sidekickData.map((t) => `  ${JSON.stringify(t.name)},`),
      "] as const;",
      "",
    ].join("\n"),
  );

  // Розширення дій: групи намірів за адресою.
  const groups = new Map();
  for (const intent of catalog.INTENTS) {
    const dir = ACTION_EXTENSION_DIRS[intent.url];
    if (!dir) throw new Error(`intent ${intent.id}: no action extension for url ${intent.url} (add it to ACTION_EXTENSION_DIRS)`);
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(intent);
  }
  const declared = new Set();
  for (const [dir, intents] of groups) {
    const tools = [];
    for (const intent of intents) {
      // Мінімізовано: Shopify обмежує розмір файлу схеми наміру (2 KB).
      files.set(`extensions/${dir}/${intent.id}.schema.json`, catalog.compactJsonFile(intentSchema(catalog, intent)));
      for (const name of intent.stagingTools) {
        if (declared.has(name)) continue;
        const tool = catalog.commandToolByName(name);
        if (!tool || tool.kind !== "action") throw new Error(`intent ${intent.id}: staging tool ${name} is not an action tool`);
        declared.add(name);
        tools.push(toolEntry(catalog, tool));
      }
    }
    if (tools.length > 0) files.set(`extensions/${dir}/tools.json`, json(tools));
  }
  for (const tool of catalog.toolsForChannel("sidekick", "action")) {
    if (!declared.has(tool.name)) throw new Error(`action tool ${tool.name} is not staged by any intent`);
  }
  return files;
}

/** Файли в каталогах розширень, які генератор мав би створити, але більше не створює (застарілі). */
export function staleGeneratedFiles(files, root = ROOT) {
  const stale = [];
  for (const dir of [DATA_EXTENSION_DIR, ...Object.values(ACTION_EXTENSION_DIRS)]) {
    const abs = path.join(root, "extensions", dir);
    if (!fs.existsSync(abs)) continue;
    for (const name of fs.readdirSync(abs)) {
      if (!(name.endsWith(".schema.json") || name === "tools.json")) continue;
      const rel = `extensions/${dir}/${name}`;
      if (!files.has(rel)) stale.push(rel);
    }
  }
  return stale;
}

/** Зібрати каталог esbuild у пам'яті (разом із zod) і завантажити як data:-модуль. */
export async function loadCatalog(root = ROOT) {
  const esbuild = await import("esbuild");
  const result = await esbuild.build({
    entryPoints: [path.join(root, CATALOG_ENTRY)],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    write: false,
    logLevel: "silent",
  });
  const code = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

async function main(argv) {
  const check = argv.includes("--check");
  const outIdx = argv.indexOf("--out");
  const outRoot = outIdx >= 0 ? path.resolve(argv[outIdx + 1] ?? "") : ROOT;
  const catalog = await loadCatalog(ROOT);
  const files = buildSidekickFiles(catalog);
  const differ = [];
  for (const [rel, content] of files) {
    const abs = path.join(outRoot, rel);
    const current = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
    if (current === content) continue;
    differ.push(rel);
    if (!check) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
  }
  const stale = staleGeneratedFiles(files, outRoot);
  if (!check) for (const rel of stale) fs.rmSync(path.join(outRoot, rel));
  if (check) {
    if (differ.length || stale.length) {
      for (const rel of differ) console.error(`differs from the catalog: ${rel}`);
      for (const rel of stale) console.error(`stale (not generated any more): ${rel}`);
      console.error("Run `npm run sidekick:tools` and commit the result.");
      return 1;
    }
    console.log(`Sidekick files are up to date (${files.size} files).`);
    return 0;
  }
  console.log(`Sidekick files: ${files.size} generated, ${differ.length} written, ${stale.length} stale removed.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
