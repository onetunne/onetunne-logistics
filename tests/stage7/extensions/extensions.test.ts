/**
 * Етап 7 (S7-5): розширення Sidekick (extensions/**), розділ [sidekick] у shopify.app.toml, генератор
 * scripts/gen-sidekick-tools.mjs, документи для власника й E2E-скрипт (docs/stage7-design.md §2, §5, §6, §14).
 *
 * - згенеровані файли (tools.json, схеми намірів, назви інструментів) = вивід генератора з каталогу; `--check` помічає
 *   змінений і застарілий файл;
 * - ліміти Shopify і наші бюджети: ≤ 20 інструментів, ≤ 5 намірів, назва ≤ 64, опис ≤ 512, опис розширення й
 *   extensions_summary (≤ 256 токенів → ≤ 512 / ≤ 700 символів ASCII), instructions.md ≤ 5 500 символів;
 * - пакет src/index.ts (esbuild) < 64 КБ, без імпортів app/ і zod; розширення робить fetch ЛИШЕ на
 *   /api/sidekick/tools/<назва з каталогу> методом POST і повертає помилку сервера як { error: { code, message } };
 * - наміри: типи й дії з переліку Shopify, ≤ 5, адреси існують у app/routes.ts, схеми без `required`, поля фільтра —
 *   ключі рядка запиту сторінки (BULK_FILTER_QUERY_KEYS), {id} — верхнє `value` з mapTo "param";
 * - документ готовності має рядок на кожен інструмент і намір; посібник власника — обов'язкові кроки.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { buildSync } from "esbuild";
import { matchRoutes, type RouteObject } from "react-router";
import { describe, expect, it } from "vitest";
import {
  BULK_FILTER_QUERY_KEYS,
  bulkFilterFromQuery,
  COMMAND_TOOLS,
  INTENTS,
  advertisedToolInputSchema,
  jsonBytes,
  normalizeOrderNumber,
  SIDEKICK_SCHEMA_LIMITS,
  toolJsonSchema,
  toolsForChannel,
  type BulkFilter,
  type CommandTool,
} from "~/modules/commands/catalog";
import { BULK_FILTER_MAX_ORDER_NUMBERS, SIDEKICK_BUDGETS, SIDEKICK_LIMITS, TOOL_NAME_RE } from "~/modules/commands/limits";
import { SIDEKICK_EXTENSIONS } from "~/modules/commands/types";
import routesConfig from "~/routes";
import { parseToml, type TomlTable, type TomlValue } from "./toml";

const ROOT = path.resolve(".");
const EXT_ROOT = path.join(ROOT, "extensions");
const GENERATOR = path.join(ROOT, "scripts/gen-sidekick-tools.mjs");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const readJson = <T = unknown>(abs: string): T => JSON.parse(fs.readFileSync(abs, "utf8")) as T;
/** Оголошена Sidekick схема входу (стиснута під ліміт Shopify; сервер перевіряє повною). */
const advertised = (c: CommandTool) => advertisedToolInputSchema(toolJsonSchema(c.input, "input"), c.name, c.sidekickOmittable ?? []);

const TOOL_SCHEMA_URL = "https://extensions.shopifycdn.com/shopifycloud/schemas/v1/tool.json";
const INTENT_SCHEMA_URL = "https://extensions.shopifycdn.com/shopifycloud/schemas/v1/intent.json";
/** Опис розширення / extensions_summary — 256 токенів; англійський ASCII ≥ 2 символи на токен → ≤ 512 символів. */
const EXTENSION_DESCRIPTION_MAX_CHARS = 512;
/** Ім'я розширення: 5–30 символів (admin-extensions/latest.md, «Configuration»). */
const NAME_MIN = 5;
const NAME_MAX = 30;
/** Друковані ASCII + перенесення рядка (англійською, D10; дешевше для токенізатора). */
const ASCII_RE = /^[\x20-\x7E\n]*$/;

/**
 * Підтримувані типи намірів і дії (https://shopify.dev/docs/apps/build/sidekick/build-app-actions.md, таблиця
 * «currently supported for app intents», прочитано 02.12.2026). Непідтримуваний тип відхиляє `shopify app deploy`.
 */
const CE = ["create", "edit"] as const;
const SHOPIFY_INTENT_TYPES: Readonly<Record<string, readonly string[]>> = {
  "application/ad": CE,
  "application/ad-group": CE,
  "application/alert-rule": CE,
  "application/calendar-event": CE,
  "application/campaign": CE,
  "application/cart-promotion": CE,
  "application/checkout-rule": CE,
  "application/collection-configuration": CE,
  "application/comparison-table": CE,
  "application/culinary-recipe": CE,
  "application/delivery-estimate": CE,
  "application/email": CE,
  "application/experiment": CE,
  "application/faq": CE,
  "application/fee-configuration": CE,
  "application/invoice": CE,
  "application/label-template": CE,
  "application/legal-page": CE,
  "application/loyalty-program": CE,
  "application/optimization-plan": CE,
  "application/packing-slip": CE,
  "application/page": CE,
  "application/product-fee": CE,
  "application/product-specification": CE,
  "application/quote": CE,
  "application/return": CE,
  "application/review": CE,
  "application/shipment": CE,
  "application/storefront-popup": CE,
  "application/ticket": CE,
  "application/visitor-restriction": CE,
  "shopify/content-localization": ["edit"],
  "shopify/Customer": ["import", "import+bulk"],
  "shopify/Discount": CE,
  "shopify/InventoryTransfer": CE,
  "shopify/OnlineStoreTheme": ["edit"],
  "shopify/Order": ["import", "import+bulk"],
  "shopify/Product": ["import", "import+bulk"],
  "shopify/ProductBundle": CE,
};
const MAP_TO = ["form_data", "hash", "param", "query_param"];

// ---------------------------------------------------------------------------------------------------------------
// Читання розширень
// ---------------------------------------------------------------------------------------------------------------

interface ToolJson {
  $schema: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}
interface ExtensionInfo {
  dir: string;
  abs: string;
  toml: TomlTable;
  ext: TomlTable;
  targeting: TomlTable[];
}

const asTables = (v: TomlValue | undefined): TomlTable[] => (Array.isArray(v) ? (v as TomlTable[]) : []);
const str = (v: TomlValue | undefined): string => (typeof v === "string" ? v : "");

function loadExtensions(): ExtensionInfo[] {
  return fs
    .readdirSync(EXT_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const abs = path.join(EXT_ROOT, d.name);
      const toml = parseToml(fs.readFileSync(path.join(abs, "shopify.extension.toml"), "utf8"));
      const exts = asTables(toml.extensions);
      expect(exts, `${d.name}: exactly one [[extensions]]`).toHaveLength(1);
      const ext = exts[0]!;
      return { dir: d.name, abs, toml, ext, targeting: asTables(ext.targeting) };
    });
}
const EXTENSIONS = loadExtensions();
const DATA_EXT = EXTENSIONS.find((e) => e.dir === SIDEKICK_EXTENSIONS.data)!;
const ACTION_EXTS = EXTENSIONS.filter((e) => str(e.ext.type) === "admin_link");
const toolsOf = (e: ExtensionInfo): ToolJson[] => {
  const file = str(e.targeting[0]?.tools);
  return file ? readJson<ToolJson[]>(path.join(e.abs, file)) : [];
};
const intentsOf = (e: ExtensionInfo): TomlTable[] => e.targeting.flatMap((t) => asTables(t.intents));

const commandKind = (name: string) => COMMAND_TOOLS.find((t) => t.name === name)?.kind;

/** Значення ключа на будь-якій глибині JSON (напр. усі `mapTo` схеми наміру). */
function valuesOf(node: unknown, key: string): unknown[] {
  if (Array.isArray(node)) return node.flatMap((v) => valuesOf(v, key));
  if (!node || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([k, v]) => [...(k === key ? [v] : []), ...valuesOf(v, key)]);
}

/** Глибокий пошук ключа в JSON (напр. `required` у схемі наміру). */
function findKey(node: unknown, key: string, at = "$"): string[] {
  if (Array.isArray(node)) return node.flatMap((v, i) => findKey(v, key, `${at}[${i}]`));
  if (!node || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([k, v]) => [...(k === key ? [`${at}.${k}`] : []), ...findKey(v, key, `${at}.${k}`)]);
}

// ---------------------------------------------------------------------------------------------------------------
// Маршрути (ті самі правила зіставлення, що в React Router)
// ---------------------------------------------------------------------------------------------------------------

interface RouteEntry {
  id?: string;
  file: string;
  path?: string;
  index?: boolean;
  children?: RouteEntry[];
}
const toRouteObjects = (entries: RouteEntry[]): RouteObject[] =>
  entries.map((e) => (e.index ? { index: true, id: e.id ?? e.file } : { path: e.path, id: e.id ?? e.file, children: e.children ? toRouteObjects(e.children) : undefined }));
function leafFileFor(pathname: string): string | null {
  const byId = new Map<string, string>();
  const walk = (es: RouteEntry[]) => es.forEach((e) => (byId.set(e.id ?? e.file, e.file), e.children && walk(e.children)));
  walk(routesConfig as unknown as RouteEntry[]);
  const matches = matchRoutes(toRouteObjects(routesConfig as unknown as RouteEntry[]), pathname) ?? [];
  const leaf = matches[matches.length - 1];
  return leaf ? (byId.get(leaf.route.id!) ?? null) : null;
}
const SAMPLE_UUID = "0b5f1c9e-3d7a-4e21-9c4b-7f2a6d8e1a01";
const toRegex = (pattern: string) => new RegExp(`^${pattern.split("/").map((seg) => (seg.startsWith(":") || /^\{.+\}$/.test(seg) ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}$`);

// ---------------------------------------------------------------------------------------------------------------
// Генератор
// ---------------------------------------------------------------------------------------------------------------

function runGenerator(args: string[]) {
  return spawnSync(process.execPath, [GENERATOR, ...args], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
}

describe("generated files (scripts/gen-sidekick-tools.mjs)", () => {
  it("the committed tools.json, intent schemas and tool names equal the generator output from the catalog (--check)", () => {
    const r = runGenerator(["--check"]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/up to date \(8 files\)/);
  });

  it("--check reports a changed file and a stale schema; a normal run rewrites and removes them", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ot-sidekick-gen-"));
    try {
      fs.cpSync(EXT_ROOT, path.join(tmp, "extensions"), { recursive: true });
      const toolsFile = path.join(tmp, "extensions", SIDEKICK_EXTENSIONS.data, "tools.json");
      const tools = readJson<ToolJson[]>(toolsFile);
      tools[0]!.description = `${tools[0]!.description} (edited by hand)`;
      fs.writeFileSync(toolsFile, `${JSON.stringify(tools, null, 2)}\n`);
      fs.writeFileSync(path.join(tmp, "extensions", "ot-sidekick-actions", "old_intent.schema.json"), "{}\n");

      const bad = runGenerator(["--check", "--out", tmp]);
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain(`differs from the catalog: extensions/${SIDEKICK_EXTENSIONS.data}/tools.json`);
      expect(bad.stderr).toContain("stale (not generated any more): extensions/ot-sidekick-actions/old_intent.schema.json");

      expect(runGenerator(["--out", tmp]).status).toBe(0);
      expect(fs.existsSync(path.join(tmp, "extensions", "ot-sidekick-actions", "old_intent.schema.json"))).toBe(false);
      expect(runGenerator(["--check", "--out", tmp]).status).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Розширення даних
// ---------------------------------------------------------------------------------------------------------------

describe(`data extension ${SIDEKICK_EXTENSIONS.data} (admin.app.tools.data)`, () => {
  it("shopify.extension.toml has the documented keys: ui_extension, api_version, one target with module, tools, instructions", () => {
    expect(DATA_EXT, "extensions/ot-sidekick-data exists").toBeDefined();
    expect(DATA_EXT.toml.api_version).toBe("2026-10");
    expect(DATA_EXT.ext.type).toBe("ui_extension");
    expect(DATA_EXT.ext.handle).toBe(SIDEKICK_EXTENSIONS.data);
    expect(DATA_EXT.targeting).toHaveLength(1);
    const t = DATA_EXT.targeting[0]!;
    expect(t.target).toBe("admin.app.tools.data");
    expect(t.module).toBe("./src/index.ts");
    expect(t.tools).toBe("./tools.json");
    expect(t.instructions).toBe("./instructions.md");
    for (const f of [t.module, t.tools, t.instructions]) expect(fs.existsSync(path.join(DATA_EXT.abs, str(f))), String(f)).toBe(true);
    expect(intentsOf(DATA_EXT)).toHaveLength(0);
  });

  it("tools.json = the catalog's Sidekick data tools (same order, names, descriptions and input schemas), within Shopify limits", () => {
    const tools = toolsOf(DATA_EXT);
    const catalog = toolsForChannel("sidekick", "data");
    expect(tools.map((t) => t.name)).toEqual(catalog.map((t) => t.name));
    tools.forEach((t, i) => {
      const c = catalog[i]!;
      expect(Object.keys(t).sort(), t.name).toEqual(["$schema", "description", "inputSchema", "name"]);
      expect(t.$schema).toBe(TOOL_SCHEMA_URL);
      expect(t.description).toBe(c.description);
      expect(t.inputSchema).toEqual(advertised(c));
      expect(t.inputSchema.type, t.name).toBe("object");
      expect(t.name.length).toBeLessThanOrEqual(SIDEKICK_LIMITS.toolNameMaxChars);
      expect(t.name).toMatch(TOOL_NAME_RE);
      expect(t.description.length, t.name).toBeLessThanOrEqual(SIDEKICK_LIMITS.toolDescriptionMaxChars);
      expect(t.description, t.name).toMatch(ASCII_RE);
    });
    expect(tools.every((t) => commandKind(t.name) === "data")).toBe(true);
  });

  it("src/tool-names.ts lists exactly the tools.json names", () => {
    const src = read(`extensions/${SIDEKICK_EXTENSIONS.data}/src/tool-names.ts`);
    const names = [...src.matchAll(/^\s+"([a-z0-9_]+)",$/gm)].map((m) => m[1]);
    expect(names).toEqual(toolsOf(DATA_EXT).map((t) => t.name));
  });

  it("instructions.md fits the budget, is English ASCII and explains read-only data, exact numbers, null, errors and confirmation on our pages", () => {
    const text = fs.readFileSync(path.join(DATA_EXT.abs, "instructions.md"), "utf8");
    expect(text.length).toBeLessThanOrEqual(SIDEKICK_BUDGETS.instructionsMaxChars);
    expect(text).toMatch(ASCII_RE);
    for (const must of ["read-only", "Quote them as given", "null value means", "net_profit", "owner_only", "ot_bulk_candidates", "ot_operation_status", "ot_form_link", "resource_link"]) {
      expect(text, must).toContain(must);
    }
    // Лише назви з каталогу.
    for (const m of text.matchAll(/`(ot_[a-z_]+)`/g)) expect(COMMAND_TOOLS.some((t) => t.name === m[1]), m[1]).toBe(true);
  });
});

/** Пакет розширення (esbuild, як збирає Shopify CLI): ESM для розміру, CJS для запуску в vm. */
function bundle(format: "esm" | "cjs") {
  return buildSync({
    entryPoints: [path.join(DATA_EXT.abs, "src/index.ts")],
    bundle: true,
    format,
    platform: "browser",
    target: "es2020",
    minify: format === "esm",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
}

describe("data extension bundle and fetch shim (src/index.ts)", () => {
  it("bundles far below 64 KB (raw and gzip), only from its own src/, with no app/, zod, React or database code", () => {
    const r = bundle("esm");
    const code = r.outputFiles[0]!.text;
    expect(code.length).toBeLessThan(SIDEKICK_LIMITS.uiExtensionBundleMaxBytes);
    expect(zlib.gzipSync(code).length).toBeLessThan(SIDEKICK_LIMITS.uiExtensionBundleMaxBytes);
    expect(code.length, "tiny shim, not a framework").toBeLessThan(8 * 1024);
    const inputs = Object.keys(r.metafile!.inputs);
    expect(inputs.length).toBeGreaterThan(0);
    for (const input of inputs) expect(input, input).toMatch(new RegExp(`^extensions/${SIDEKICK_EXTENSIONS.data}/src/`));
    for (const banned of ["zod", "drizzle", "react", "pglite", "app/modules"]) expect(code.toLowerCase(), banned).not.toContain(banned);
    // Вихідний код: лише відносний імпорт власного файлу.
    for (const file of fs.readdirSync(path.join(DATA_EXT.abs, "src"))) {
      const src = fs.readFileSync(path.join(DATA_EXT.abs, "src", file), "utf8");
      for (const m of src.matchAll(/^\s*import\s[^;]*?from\s+"([^"]+)"/gm)) expect(m[1], `${file}: ${m[1]}`).toMatch(/^\.\/[a-z-]+$/);
      expect(src, file).not.toMatch(/["'`]~\/|\.\.\//);
    }
  });

  it("has exactly one fetch, to a relative path (the sandbox adds the app URL and the ID token), and no absolute URL", () => {
    const code = bundle("esm").outputFiles[0]!.text;
    expect(code.match(/\bfetch\(/g) ?? []).toHaveLength(1);
    expect(code).not.toMatch(/https?:\/\//);
    expect(code).not.toMatch(/XMLHttpRequest|sendBeacon|WebSocket|importScripts|localStorage|document\./);
  });

  /** Запустити пакет у vm з підробленими `shopify.tools.register` і `fetch`. */
  function loadShim(fetchImpl: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<unknown>) {
    const code = bundle("cjs").outputFiles[0]!.text;
    const registered: Array<{ name: string; handler: (input: unknown) => Promise<unknown> }> = [];
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
    const context = vm.createContext({
      module: { exports: {} as Record<string, unknown> },
      shopify: { tools: { register: (name: string, handler: (input: unknown) => Promise<unknown>) => registered.push({ name, handler }) } },
      fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
        calls.push({ url, ...init });
        return fetchImpl(url, init);
      },
    });
    vm.runInContext(`${code}\nmodule.exports.default();`, context);
    return { registered, calls };
  }
  const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const reply = (status: number, body: unknown, jsonOk = true) =>
    Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => (jsonOk ? Promise.resolve(body) : Promise.reject(new SyntaxError("not json"))) });

  it("registers exactly the tools.json names and calls only POST /api/sidekick/tools/<name> with the input as JSON", async () => {
    const shim = loadShim((url) => reply(200, { ok: true, url }));
    const names = toolsOf(DATA_EXT).map((t) => t.name);
    expect(shim.registered.map((r) => r.name)).toEqual(names);
    expect(shim.calls, "no request at registration").toHaveLength(0);
    for (const { name, handler } of shim.registered) {
      const before = shim.calls.length;
      const input = { orderNumber: "#1850", nested: { a: [1, 2] } };
      const result = plain(await handler(input));
      expect(shim.calls.length - before, name).toBe(1);
      const call = shim.calls[shim.calls.length - 1]!;
      expect(call.url).toBe(`/api/sidekick/tools/${name}`);
      expect(names).toContain(call.url.slice("/api/sidekick/tools/".length));
      expect(call.method).toBe("POST");
      expect(call.headers["Content-Type"]).toBe("application/json");
      expect(JSON.parse(call.body)).toEqual(input);
      expect(result).toEqual({ ok: true, url: `/api/sidekick/tools/${name}` });
    }
    // Не об'єкт (немає входу) → порожній об'єкт.
    await shim.registered[0]!.handler(undefined);
    expect(shim.calls[shim.calls.length - 1]!.body).toBe("{}");
  });

  it("passes the server's { error: { code, message } } through (and only that); maps network, 401 and non-JSON failures to codes", async () => {
    const cases: Array<[() => Promise<unknown>, unknown]> = [
      [() => reply(403, { error: { code: "owner_only", message: "Finance is available to the store owner only." }, extra: "dropped" }), { error: { code: "owner_only", message: "Finance is available to the store owner only." } }],
      [() => reply(400, { error: { code: "invalid_input", message: "Invalid input: orderNumber" } }), { error: { code: "invalid_input", message: "Invalid input: orderNumber" } }],
      [() => reply(401, null, false), { error: { code: "unauthenticated", message: "The app answered with HTTP 401." } }],
      [() => reply(502, null, false), { error: { code: "error", message: "The app answered with HTTP 502." } }],
      [() => reply(200, [1, 2]), { error: { code: "error", message: "The app answered with HTTP 200." } }],
      [() => Promise.reject(new TypeError("Failed to fetch")), { error: { code: "unavailable", message: "The ONE TUNNE Logistics app could not be reached. Try again later." } }],
    ];
    for (const [impl, expected] of cases) {
      const shim = loadShim(impl);
      expect(plain(await shim.registered[0]!.handler({}))).toEqual(expected);
    }
  });
});


// ---------------------------------------------------------------------------------------------------------------
// Розширення дій (наміри)
// ---------------------------------------------------------------------------------------------------------------

describe("action extensions (admin_link, admin.app.intent.link)", () => {
  it("every action extension: documented keys, one target with a /app URL, existing schema/tools/instructions files", () => {
    expect(ACTION_EXTS.map((e) => e.dir).sort()).toEqual(["ot-sidekick-actions", "ot-sidekick-documents", "ot-sidekick-shipment"]);
    expect(ACTION_EXTS.map((e) => e.dir)).toContain(SIDEKICK_EXTENSIONS.action);
    for (const e of ACTION_EXTS) {
      expect(e.ext.handle, e.dir).toBe(e.dir);
      expect(e.targeting, e.dir).toHaveLength(1);
      const t = e.targeting[0]!;
      expect(Object.keys(t).every((k) => ["target", "url", "tools", "instructions", "intents"].includes(k)), `${e.dir}: ${Object.keys(t).join(",")}`).toBe(true);
      expect(t.target).toBe("admin.app.intent.link");
      expect(str(t.url)).toMatch(/^\/app\/[A-Za-z0-9._/{}-]+$/);
      expect(fs.existsSync(path.join(e.abs, str(t.instructions))), `${e.dir} instructions`).toBe(true);
      if (t.tools !== undefined) expect(fs.existsSync(path.join(e.abs, str(t.tools))), `${e.dir} tools`).toBe(true);
      const intents = intentsOf(e);
      expect(intents.length, e.dir).toBeGreaterThan(0);
      for (const i of intents) {
        expect(Object.keys(i).sort(), e.dir).toEqual(["action", "schema", "type"]);
        expect(fs.existsSync(path.join(e.abs, str(i.schema))), `${e.dir} ${String(i.schema)}`).toBe(true);
      }
    }
  });

  it("all extensions: unique handles, names of 5–30 characters, English ASCII descriptions within budget, no empty uid", () => {
    const handles = EXTENSIONS.map((e) => str(e.ext.handle));
    expect(new Set(handles).size).toBe(handles.length);
    for (const e of EXTENSIONS) {
      const name = str(e.ext.name);
      expect(name.length, `${e.dir} name`).toBeGreaterThanOrEqual(NAME_MIN);
      expect(name.length, `${e.dir} name`).toBeLessThanOrEqual(NAME_MAX);
      expect(str(e.ext.handle)).toMatch(/^[a-z0-9-]{1,100}$/);
      const description = str(e.ext.description);
      expect(description.length, `${e.dir} description`).toBeGreaterThan(40);
      expect(description.length, `${e.dir} description`).toBeLessThanOrEqual(EXTENSION_DESCRIPTION_MAX_CHARS);
      expect(description, e.dir).toMatch(ASCII_RE);
      expect(description, e.dir).toContain("ONE TUNNE");
      // Shopify CLI дописує uid сам; порожнє значення заборонене документацією.
      if ("uid" in e.ext) expect(str(e.ext.uid).length, `${e.dir} uid`).toBeGreaterThan(0);
      const instructions = fs.readFileSync(path.join(e.abs, "instructions.md"), "utf8");
      expect(instructions.length, `${e.dir} instructions.md`).toBeLessThanOrEqual(SIDEKICK_BUDGETS.instructionsMaxChars);
      expect(instructions, `${e.dir} instructions.md`).toMatch(ASCII_RE);
    }
  });

  it("intents: ≤ 5 in the app, each catalog intent exactly once with the same type, action and URL; types/actions from Shopify's supported list", () => {
    const declared = ACTION_EXTS.flatMap((e) => intentsOf(e).map((i) => ({ dir: e.dir, url: str(e.targeting[0]!.url), type: str(i.type), action: str(i.action), schema: str(i.schema) })));
    expect(declared.length).toBeLessThanOrEqual(SIDEKICK_LIMITS.maxIntents);
    expect(declared).toHaveLength(INTENTS.length);
    for (const d of declared) expect(SHOPIFY_INTENT_TYPES[d.type] ?? [], `${d.type} ${d.action}`).toContain(d.action);
    // Пара тип × дія не повторюється (інакше потрібна matchValue — не використовуємо).
    expect(new Set(declared.map((d) => `${d.type}:${d.action}`)).size).toBe(declared.length);
    for (const intent of INTENTS) {
      const hits = declared.filter((d) => d.schema === `./${intent.id}.schema.json`);
      expect(hits, intent.id).toHaveLength(1);
      expect(hits[0]).toMatchObject({ type: intent.type, action: intent.action, url: intent.url });
    }
  });

  it("intent URLs open real /app pages from app/routes.ts (not the :section placeholder) and fit the 500-character query budget", () => {
    const expected: Record<string, string> = {
      "/app/bulk/waybills.create": "pages/bulk-operation.tsx",
      "/app/bulk/documents.print": "pages/bulk-operation.tsx",
      "/app/sidekick/shipment/{id}": "pages/sidekick-shipment.tsx",
    };
    for (const e of ACTION_EXTS) {
      const url = str(e.targeting[0]!.url);
      const concrete = url.replace("{id}", SAMPLE_UUID);
      expect(leafFileFor(concrete), url).toBe(expected[url]);
      expect(concrete.length).toBeLessThanOrEqual(SIDEKICK_BUDGETS.intentUrlMaxChars);
    }
    // Демо-аналога сторінки наміру відправлення немає (лише /app).
    expect(leafFileFor(`/demo/sidekick/shipment/${SAMPLE_UUID}`)).not.toBe("pages/sidekick-shipment.tsx");
  });

  it("intent schemas: intent.json meta-schema, $ref to the canonical type, no `required` anywhere, valid mapTo, every {placeholder} mapped", () => {
    for (const e of ACTION_EXTS) {
      const url = str(e.targeting[0]!.url);
      const placeholders = [...url.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]);
      for (const i of intentsOf(e)) {
        const schema = readJson<Record<string, any>>(path.join(e.abs, str(i.schema)));
        const where = `${e.dir}/${String(i.schema)}`;
        expect(schema.$schema, where).toBe(INTENT_SCHEMA_URL);
        expect(schema.inputSchema.$ref, where).toBe(`https://extensions.shopifycdn.com/shopifycloud/schemas/v1/${str(i.type)}.json`);
        expect(schema.inputSchema.type, where).toBe("object");
        expect(typeof schema.inputSchema.properties, where).toBe("object");
        expect(findKey(schema, "required"), where).toEqual([]);
        const mapTo = valuesOf(schema, "mapTo");
        expect(mapTo.length, where).toBeGreaterThan(0);
        for (const m of mapTo) expect(MAP_TO, `${where} ${String(m)}`).toContain(m);
        if (placeholders.length === 0) {
          // Створення: без верхнього value (воно перевіряється на кожному виклику — build-app-actions.md).
          expect(schema.value, where).toBeUndefined();
        } else {
          expect(schema.value, where).toMatchObject({ type: "string", mapTo: "param" });
          expect(placeholders, where).toEqual([schema.value.fieldName]);
        }
        for (const [key, prop] of Object.entries<Record<string, unknown>>(schema.inputSchema.properties)) {
          expect(prop.mapTo, `${where} ${key}`).toBe("query_param");
          expect(prop.fieldName, `${where} ${key}`).toBe(BULK_FILTER_QUERY_KEYS[key as keyof typeof BULK_FILTER_QUERY_KEYS]);
        }
      }
    }
  });

  it("filter intents carry every bulk filter field; the largest filter in the landing URL reads back as the same filter on the page (≤ 500 chars)", () => {
    const filter: BulkFilter = {
      status: ["paid", "awaiting_review", "needs_correction", "waybill_created", "awaiting_picking"],
      country: "DE",
      orderNumbers: Array.from({ length: BULK_FILTER_MAX_ORDER_NUMBERS }, (_, k) => `#${10_000_000 + k}`),
      problemCategory: "address",
      placedFrom: "2026-11-01",
      placedTo: "2026-11-30",
      priority: "urgent",
      delay: "waiting_waybill",
    };
    for (const intent of INTENTS.filter((i) => !i.url.includes("{"))) {
      const e = ACTION_EXTS.find((x) => intentsOf(x).some((i) => str(i.schema) === `./${intent.id}.schema.json`))!;
      const schema = readJson<{ inputSchema: { properties: Record<string, { fieldName: string }> } }>(path.join(e.abs, `${intent.id}.schema.json`));
      expect(Object.keys(schema.inputSchema.properties).sort(), intent.id).toEqual(Object.keys(BULK_FILTER_QUERY_KEYS).sort());
      // Припущення до перевірки на тестовому магазині: query_param = рядкове значення (масив → через кому).
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(filter)) params.set(schema.inputSchema.properties[key]!.fieldName, String(value));
      const landing = `${intent.url}?${params.toString()}`;
      expect(landing.length, intent.id).toBeLessThanOrEqual(SIDEKICK_BUDGETS.intentUrlMaxChars);
      const back = bulkFilterFromQuery(new URL(landing, "https://app.example").searchParams);
      expect(back.ok, intent.id).toBe(true);
      expect(back.ok && back.filter, intent.id).toEqual({ ...filter, orderNumbers: filter.orderNumbers!.map(normalizeOrderNumber) });
    }
  });

  it("staging tools: each catalog action tool is declared exactly once, equals the catalog, and its page is the extension's intent URL", () => {
    const declared = ACTION_EXTS.flatMap((e) => toolsOf(e).map((t) => ({ dir: e.dir, url: str(e.targeting[0]!.url), tool: t })));
    const catalog = toolsForChannel("sidekick", "action");
    expect(declared.map((d) => d.tool.name).sort()).toEqual(catalog.map((t) => t.name).sort());
    for (const { dir, url, tool } of declared) {
      const c0 = catalog.find((t) => t.name === tool.name)!;
      expect(tool.$schema).toBe(TOOL_SCHEMA_URL);
      expect(tool.description).toBe(c0.description);
      expect(tool.inputSchema).toEqual(advertised(c0));
      expect(toRegex(`/app${c0.stagingPage!}`).test(url.replace("{id}", SAMPLE_UUID)), `${tool.name} @ ${dir}`).toBe(true);
      expect(INTENTS.some((i) => i.url === url && i.stagingTools.includes(c0.name)), `${tool.name} @ ${dir}`).toBe(true);
    }
  });

  it("the app declares ≤ 20 tools in total (= the catalog's Sidekick tools), unique names, data tools only in the data extension", () => {
    const all = EXTENSIONS.flatMap((e) => toolsOf(e).map((t) => ({ dir: e.dir, name: t.name })));
    expect(all.length).toBeLessThanOrEqual(SIDEKICK_LIMITS.maxTools);
    expect(all.length).toBe(toolsForChannel("sidekick").length);
    expect(new Set(all.map((t) => t.name)).size).toBe(all.length);
    for (const t of all) expect(commandKind(t.name), `${t.dir}: ${t.name}`).toBe(t.dir === SIDEKICK_EXTENSIONS.data ? "data" : "action");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// shopify.app.toml
// ---------------------------------------------------------------------------------------------------------------

describe("Shopify deploy size limits (found by `shopify app deploy`, not in the Sidekick docs)", () => {
  const allTools = () => ACTION_EXTS.concat(DATA_EXT).flatMap((e) => toolsOf(e));

  it("every tool inputSchema is ≤ 1000 bytes as minified JSON (Shopify: 1 KB per tool)", () => {
    const tools = allTools();
    expect(tools.length).toBeGreaterThan(0);
    for (const t of tools) expect(jsonBytes(t.inputSchema), t.name).toBeLessThanOrEqual(SIDEKICK_SCHEMA_LIMITS.toolInputSchemaMaxBytes);
    expect(SIDEKICK_SCHEMA_LIMITS.toolInputSchemaMaxBytes).toBeLessThanOrEqual(1000);
  });

  it("every intent schema file is ≤ 2000 bytes as written (Shopify: 2 KB per file)", () => {
    for (const e of ACTION_EXTS) {
      for (const i of intentsOf(e)) {
        const size = fs.statSync(path.join(e.abs, str(i.schema))).size;
        expect(size, `${e.dir}/${String(i.schema)}`).toBeLessThanOrEqual(SIDEKICK_SCHEMA_LIMITS.intentSchemaFileMaxBytes);
      }
    }
    expect(SIDEKICK_SCHEMA_LIMITS.intentSchemaFileMaxBytes).toBeLessThanOrEqual(2000);
  });

  it("the advertised schema only narrows the catalog: same required fields, no new properties, omits only sidekickOmittable fields", () => {
    for (const c of [...toolsForChannel("sidekick", "data"), ...toolsForChannel("sidekick", "action")]) {
      const full = toolJsonSchema(c.input, "input") as { properties?: Record<string, any>; required?: string[] };
      const adv = advertised(c) as { properties?: Record<string, any>; required?: string[] };
      expect(adv.required ?? [], c.name).toEqual(full.required ?? []);
      const omitted: string[] = [];
      const walk = (f: Record<string, any> | undefined, a: Record<string, any> | undefined, prefix: string) => {
        for (const key of Object.keys(a ?? {})) expect(Object.keys(f ?? {}), `${c.name} ${prefix}${key}`).toContain(key);
        for (const [key, value] of Object.entries(f ?? {})) {
          if (!a || !(key in a)) omitted.push(`${prefix}${key}`);
          else if (value?.properties) walk(value.properties, a[key]?.properties, `${prefix}${key}.`);
        }
      };
      walk(full.properties, adv.properties, "");
      for (const o of omitted) expect(c.sidekickOmittable ?? [], `${c.name}: ${o} omitted`).toContain(o);
      // Опущене поле сервер і далі приймає (повна zod-схема каталогу).
      for (const o of omitted) expect(o.split(".").reduce<any>((p, k) => p?.properties?.[k], full), `${c.name} ${o}`).toBeDefined();
    }
  });
});

describe("shopify.app.toml [sidekick]", () => {
  const app = parseToml(read("shopify.app.toml"));

  it("has extensions_summary (required with Sidekick extensions) within ≤ 700 characters of English ASCII", () => {
    const summary = str((app.sidekick as TomlTable | undefined)?.extensions_summary);
    expect(summary.length).toBeGreaterThan(80);
    expect(summary.length).toBeLessThanOrEqual(SIDEKICK_BUDGETS.extensionsSummaryMaxChars);
    expect(summary.length).toBeLessThanOrEqual(EXTENSION_DESCRIPTION_MAX_CHARS);
    expect(summary).toMatch(ASCII_RE);
    expect(summary).toContain("ONE TUNNE");
  });

  it("Sidekick needs no new access scopes and keeps the embedded app configuration", () => {
    expect(app.embedded).toBe(true);
    const scopes = str((app.access_scopes as TomlTable).scopes).split(",");
    expect(scopes.sort()).toEqual(["read_inventory", "read_products", "write_inventory", "write_merchant_managed_fulfillment_orders", "write_orders", "write_shipping"]);
    expect((app.webhooks as TomlTable).api_version).toBe("2026-10");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Документи й скрипти
// ---------------------------------------------------------------------------------------------------------------

describe("docs/sidekick-readiness.md and docs/stage7-testing.md", () => {
  it("the readiness table has a row for every catalog tool and intent, and names every extension", () => {
    const doc = read("docs/sidekick-readiness.md");
    for (const t of COMMAND_TOOLS) expect(doc, t.name).toMatch(new RegExp(`^\\| \`${t.name}\` \\|`, "m"));
    for (const i of INTENTS) expect(doc, i.id).toMatch(new RegExp(`^\\| \`${i.id}\` \\|`, "m"));
    for (const e of EXTENSIONS) expect(doc, e.dir).toContain(`extensions/${e.dir}`);
  });

  it("the owner's guide covers the CLI version, a separate dev app, deploy --no-release, Ukrainian prompts, staff vs owner, mobile, IP allowlist and the demo E2E", () => {
    const doc = read("docs/stage7-testing.md");
    for (const must of [
      "npx @shopify/cli@latest",
      "3.94",
      "shopify app config link",
      "shopify app deploy --no-release",
      "IP allowlist",
      "Які замовлення без накладних",
      "працівник",
      "мобільн",
      "320",
      "npm run test:e2e:stage7",
      "NOVA_POST_SHIPMENTS_ENABLED",
      "command_journal",
      "owner_only",
      "npm run sidekick:tools",
    ]) {
      expect(doc, must).toContain(must);
    }
  });
});

describe("npm scripts", () => {
  it("sidekick:tools runs the generator; test:e2e:stage7 runs scripts/e2e-stage7.mjs, which parses and uses only /demo pages", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["sidekick:tools"]).toBe("node scripts/gen-sidekick-tools.mjs");
    expect(pkg.scripts["test:e2e:stage7"]).toBe("node scripts/e2e-stage7.mjs");
    const script = path.join(ROOT, "scripts/e2e-stage7.mjs");
    const r = spawnSync(process.execPath, ["--check", script], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const src = fs.readFileSync(script, "utf8");
    for (const v of ["BASE_URL", "SCREENSHOTS_DIR", "E2E_SKIP_PHONES", "E2E_SKIP_EN", "E2E_TIMEOUT"]) expect(src, v).toContain(`process.env.${v}`);
    expect(src).toContain("e2e-stage7-report.json");
    expect(src).not.toMatch(/["'`]\/app\//);
  });
});
