/**
 * Етап 7 (S7-0): каталог інструментів і намірів Sidekick проти офіційних лімітів Shopify і власних правил
 * (docs/stage7-design.md §2, §5, §6, §8):
 * - ≤ 20 інструментів (дані + дії), ≤ 5 намірів; назва ≤ 64 /^[a-z][a-z0-9_]*$/; опис ≤ 512, ASCII англійською;
 * - інструменти даних — risk "read", дій — "stage" зі сторінкою наміру; фінанси — лише власник (ownerOnly ⇔ finance.view
 *   ⇔ клас даних amounts); канал sidekick у кожного, дії — лише sidekick;
 * - схеми входу й виходу суворі (additionalProperties: false у кожному об'єкті), JSON Schema будується;
 * - жоден ключ входу/виходу не схожий на персональні дані (PII_KEY_RE етапу 6), крім `name` посилання-ресурсу;
 * - посилання — масив `results` у формі build-app-data.md: `{ url: "app://app/…" }` (сторінка) або resource_link з
 *   type, uri (gid), name, mimeType (усі обов'язкові; mimeType = тип наміру gid-ресурсу);
 * - схеми значень намірів без `required`; адреси намірів і сторінки інструментів існують у app/routes.ts;
 * - наявні сервіси-джерела справді експортують названі символи; копії переліків = оригінали;
 * - каталог імпортує лише zod і чисті модулі (без .server, бази, React) — його читає генератор tools.json;
 * - фільтр масових операцій: найбільший — у межах 500 символів адреси; рядок запиту ↔ фільтр без втрат;
 * - реалістичні найбільші відповіді вкладаються в 8 000 символів (межі списків узгоджені з бюджетом);
 * - відбиток списку елементів (bulkIdsSha256) — контракт §7.3.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  MATERIAL_UNITS,
  ORDER_PRIORITIES,
  PACKAGING_MATERIAL_KINDS,
  PACKING_STATUSES,
  PRODUCTION_BATCH_STATUSES,
  shipmentStatusEnum,
  STOCK_ALERT_KINDS,
} from "~/db/schema";
import { OWNER_ONLY_PERMISSIONS, PERMISSIONS } from "~/domain/permissions";
import { PERIOD_PRESETS } from "~/lib/periods";
import { bulkIdsSha256 } from "~/modules/bulk-operations/digest.server";
import {
  ACTION_TOOLS,
  appGid,
  appLinkUrl,
  appPageLinkSchema,
  bulkFilterFromQuery,
  bulkFilterSchema,
  bulkFilterToQuery,
  COMMAND_TOOLS,
  commandToolByName,
  DATA_TOOLS,
  FINANCE_PERIOD_PRESETS,
  INTENT_DOCUMENTS,
  INTENTS,
  MATERIAL_KIND_CODES,
  MATERIAL_UNIT_CODES,
  normalizeOrderNumber,
  PACKING_QUEUE_TAB_CODES,
  PACKING_STATUS_CODES,
  PRIORITY_CODES,
  PROBLEM_CATEGORY_CODES,
  PROBLEM_SOURCE_CODES,
  PRODUCTION_BATCH_STATUS_CODES,
  PRODUCTION_STATS_PERIODS,
  RESOURCE_LINK_TYPES,
  resourceLinkSchema,
  SHIPMENT_STATUS_CODES,
  STOCK_ALERT_CODES,
  STOCK_LEVEL_CODES,
  STOCK_TRACKING_CODES,
  toolJsonSchema,
  toolLinkSchema,
  toolsForChannel,
  type BulkFilter,
} from "~/modules/commands/catalog";
import {
  BULK_FILTER_MAX_ORDER_NUMBERS,
  BULK_MAX_ITEMS,
  DOCUMENT_PART_SIZE,
  JOURNAL_RETENTION_DAYS,
  PREVIEW_TTL_MS,
  RESPONSE_LIST_LIMITS,
  RESPONSE_TITLE_MAX_CHARS,
  SIDEKICK_BUDGETS,
  SIDEKICK_LIMITS,
  TOOL_NAME_RE,
} from "~/modules/commands/limits";
import {
  BULK_ACTIVE_STATUSES,
  BULK_KIND_PERMISSIONS,
  BULK_KINDS,
  BULK_PAGE_KINDS,
  BULK_STATUSES,
  BULK_TERMINAL_STATUSES,
  BULK_TRANSITIONS,
  INTENT_TYPES,
  type BulkStatus,
} from "~/modules/commands/types";
import { PII_KEY_RE } from "~/modules/finance/core/details";
import { STOCK_LEVEL_STATUSES } from "~/modules/inventory/alerts";
import { MAX_LABEL_ORDERS, MAX_PRINT_ORDERS } from "~/modules/packing/constants";
import { QUEUE_TABS } from "~/modules/packing/queue-filters";
import { PROBLEM_CATEGORIES, PROBLEM_SOURCES } from "~/modules/problems/categories";
import { STATS_PERIODS } from "~/modules/production/stats";
import { STOCK_TRACKING_STATES } from "~/modules/warehouse/constants";
import routesConfig from "~/routes";

type Json = Record<string, unknown>;

/** Обхід JSON Schema: кожен вузол-об'єкт зі шляхом. */
function walkSchema(node: unknown, visit: (n: Json, at: string) => void, at = "$"): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((x, i) => walkSchema(x, visit, `${at}[${i}]`));
    return;
  }
  const n = node as Json;
  visit(n, at);
  for (const [k, v] of Object.entries(n)) {
    if (k === "properties" && v && typeof v === "object") {
      for (const [p, s] of Object.entries(v as Json)) walkSchema(s, visit, `${at}.${p}`);
    } else if (typeof v === "object") walkSchema(v, visit, `${at}/${k}`);
  }
}

/** Вузол — посилання-ресурс (resourceLinkSchema): лише там дозволено ключ `name`. */
const isResourceLink = (n: Json) => {
  const props = n.properties as Json | undefined;
  return Boolean(props && (props.type as Json | undefined)?.const === "resource_link" && "uri" in props && "name" in props);
};
/** Вузол — посилання на сторінку застосунку (appPageLinkSchema): лише `url`. */
const isAppPageLink = (n: Json) => {
  const props = n.properties as Json | undefined;
  return Boolean(props && Object.keys(props).join() === "url");
};

function strictViolations(schema: Json): string[] {
  const out: string[] = [];
  walkSchema(schema, (n, at) => {
    if (n.type === "object" && n.additionalProperties !== false) out.push(at);
  });
  return out;
}

function piiKeys(schema: Json): string[] {
  const out: string[] = [];
  walkSchema(schema, (n, at) => {
    if (n.type !== "object" || !n.properties) return;
    for (const key of Object.keys(n.properties as Json)) {
      if (key === "name" && isResourceLink(n)) continue;
      if (PII_KEY_RE.test(key)) out.push(`${at}.${key}`);
    }
  });
  return out;
}

function requiredAnywhere(schema: Json): string[] {
  const out: string[] = [];
  walkSchema(schema, (n, at) => {
    if ("required" in n) out.push(at);
  });
  return out;
}

const ascii = /^[\x20-\x7E]+$/;

// --- маршрути app/routes.ts (діти макета /app) ---
interface RouteEntry {
  id?: string;
  file: string;
  path?: string;
  index?: boolean;
  children?: RouteEntry[];
}
const appChildren = (routesConfig as unknown as RouteEntry[]).find((r) => r.path === "app")!.children!;
const demoChildren = (routesConfig as unknown as RouteEntry[]).find((r) => r.path === "demo")!.children!;
const appPatterns = appChildren.filter((r) => r.path !== ":section").map((r) => (r.index ? "" : r.path!));
const toRegex = (pattern: string) => new RegExp(`^${pattern.split("/").map((seg) => (seg.startsWith(":") ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}$`);
/** Шлях застосунку без /app (шаблони :x і {x} замінюються зразком) → чи є маршрут (крім заглушки :section). */
function appRouteExists(pagePath: string): boolean {
  const concrete = pagePath.replace(/\{[a-z]+\}/gi, "00000000-0000-4000-8000-000000000001").replace(/:([A-Za-z]+)/g, (_m, p: string) => (p === "kind" ? "waybills.create" : "00000000-0000-4000-8000-000000000001"));
  const rel = concrete.replace(/^\//, "");
  return appPatterns.some((p) => toRegex(p).test(rel));
}

describe("limits (official Shopify values and our budgets)", () => {
  it("are the documented numbers", () => {
    expect(SIDEKICK_LIMITS).toMatchObject({
      maxTools: 20,
      maxIntents: 5,
      toolNameMaxChars: 64,
      toolDescriptionMaxChars: 512,
      dataResponseMs: 1000,
      actionResponseMs: 3000,
      responseMaxTokens: 4000,
      queryStringMaxChars: 500,
      launchMessageMaxChars: 5500,
    });
    expect(SIDEKICK_BUDGETS).toMatchObject({ responseMaxChars: 8000, dataToolP95Ms: 700, intentUrlMaxChars: 500, requestBodyMaxBytes: 8192 });
    expect(BULK_MAX_ITEMS).toBe(500);
    expect(PREVIEW_TTL_MS).toBe(15 * 60 * 1000);
    expect(JOURNAL_RETENTION_DAYS).toBe(180);
    // Частини друку = наявні межі сторінок друку й етикеток (D4: документи синхронні, межі не змінюються).
    expect(DOCUMENT_PART_SIZE).toEqual({ packing: MAX_PRINT_ORDERS, invoice: MAX_PRINT_ORDERS, labels: MAX_LABEL_ORDERS });
  });
});

describe("catalog vs Shopify limits", () => {
  it("≤ 20 tools in total (data + action), ≤ 5 intents, unique tool names and intent ids", () => {
    expect(COMMAND_TOOLS.length).toBeLessThanOrEqual(SIDEKICK_LIMITS.maxTools);
    expect(DATA_TOOLS.length + ACTION_TOOLS.length).toBe(COMMAND_TOOLS.length);
    expect(INTENTS.length).toBeLessThanOrEqual(SIDEKICK_LIMITS.maxIntents);
    expect(new Set(COMMAND_TOOLS.map((t) => t.name)).size).toBe(COMMAND_TOOLS.length);
    expect(new Set(INTENTS.map((i) => i.id)).size).toBe(INTENTS.length);
    // Обережне припущення: кожна пара type × action — окремий намір; повторів пар немає.
    expect(new Set(INTENTS.map((i) => `${i.type}:${i.action}:${i.url}`)).size).toBe(INTENTS.length);
  });

  it("names: /^[a-z][a-z0-9_]*$/, ≤ 64, prefixed ot_; descriptions: ASCII English, 1..512", () => {
    for (const t of COMMAND_TOOLS) {
      expect(t.name, t.name).toMatch(TOOL_NAME_RE);
      expect(t.name.length, t.name).toBeLessThanOrEqual(SIDEKICK_LIMITS.toolNameMaxChars);
      expect(t.name.startsWith("ot_"), t.name).toBe(true);
      expect(t.description.length, t.name).toBeGreaterThan(40);
      expect(t.description.length, `${t.name}: ${t.description.length}`).toBeLessThanOrEqual(SIDEKICK_LIMITS.toolDescriptionMaxChars);
      expect(t.description, t.name).toMatch(ascii);
    }
    for (const i of INTENTS) {
      expect(i.description, i.id).toMatch(ascii);
      expect(i.description.length, i.id).toBeLessThanOrEqual(SIDEKICK_LIMITS.toolDescriptionMaxChars);
    }
  });

  it("data tools are read-only (risk read, no staging page); action tools only stage (risk stage, staging page of an intent)", () => {
    expect(DATA_TOOLS.length).toBeGreaterThan(0);
    expect(ACTION_TOOLS.length).toBeGreaterThan(0);
    for (const t of DATA_TOOLS) {
      expect(t.risk, t.name).toBe("read");
      expect(t.stagingPage, t.name).toBeUndefined();
      expect(t.queryBudget, t.name).toBeGreaterThanOrEqual(1);
    }
    for (const t of ACTION_TOOLS) {
      expect(t.risk, t.name).toBe("stage");
      expect(t.stagingPage, t.name).toBeDefined();
      expect(t.channels, t.name).toEqual(["sidekick"]);
      const hosts = INTENTS.filter((i) => i.stagingTools.includes(t.name));
      expect(hosts.length, `${t.name} is registered by some intent page`).toBeGreaterThan(0);
      for (const i of hosts) expect(toRegex(`/app${t.stagingPage!}`).test(i.url.replace(/\{id\}/, "x")), `${t.name} ↔ ${i.id}`).toBe(true);
    }
    for (const i of INTENTS) for (const name of i.stagingTools) expect(commandToolByName(name)?.kind, `${i.id} → ${name}`).toBe("action");
    for (const t of COMMAND_TOOLS) {
      expect(t.queryBudget, t.name).toBeGreaterThanOrEqual(0);
      expect(t.queryBudget, t.name).toBeLessThanOrEqual(SIDEKICK_BUDGETS.queryBudgetCeiling);
      expect(Number.isInteger(t.queryBudget), t.name).toBe(true);
    }
  });

  it("channels: every tool is a Sidekick tool; no WhatsApp in stage 7; toolsForChannel splits by kind", () => {
    for (const t of COMMAND_TOOLS) {
      expect(t.channels, t.name).toContain("sidekick");
      expect(t.channels, t.name).not.toContain("whatsapp");
    }
    expect(toolsForChannel("sidekick", "data").map((t) => t.name)).toEqual(DATA_TOOLS.map((t) => t.name));
    expect(toolsForChannel("sidekick", "action").map((t) => t.name)).toEqual(ACTION_TOOLS.map((t) => t.name));
    expect(toolsForChannel("telegram").every((t) => t.kind === "data")).toBe(true);
    expect(toolsForChannel("whatsapp")).toEqual([]);
  });

  it("permissions: real permissions; finance ⇔ owner only ⇔ amounts; nothing else needs an owner-only permission", () => {
    for (const t of COMMAND_TOOLS) {
      if (t.permission !== null) expect(PERMISSIONS, t.name).toContain(t.permission);
      const finance = t.permission === "finance.view";
      expect(t.ownerOnly, t.name).toBe(finance);
      expect(t.dataClasses.includes("amounts"), t.name).toBe(finance);
      expect(t.name.startsWith("ot_finance_"), t.name).toBe(finance);
      if (!finance && t.permission) expect(OWNER_ONLY_PERMISSIONS, t.name).not.toContain(t.permission);
    }
    expect(COMMAND_TOOLS.filter((t) => t.permission === null).map((t) => t.name)).toEqual(["ot_help"]);
    expect(DATA_TOOLS.filter((t) => t.ownerOnly).map((t) => t.name).sort()).toEqual(["ot_finance_attention", "ot_finance_breakdown", "ot_finance_order", "ot_finance_summary"]);
  });
});

describe("schemas", () => {
  it("every input and output builds a JSON Schema, and every object in it is strict (additionalProperties: false)", () => {
    const problems: string[] = [];
    for (const t of COMMAND_TOOLS) {
      const input = toolJsonSchema(t.input, "input");
      const output = toolJsonSchema(t.output, "output");
      expect(input.type, t.name).toBe("object");
      problems.push(...strictViolations(input).map((p) => `${t.name} input ${p}`));
      problems.push(...strictViolations(output).map((p) => `${t.name} output ${p}`));
    }
    expect(problems).toEqual([]);
  });

  it("no input or output key looks like personal data (stage-6 PII_KEY_RE), except the fixed `name` of a resource link", () => {
    const problems: string[] = [];
    for (const t of COMMAND_TOOLS) {
      problems.push(...piiKeys(toolJsonSchema(t.input, "input")).map((p) => `${t.name} input ${p}`));
      problems.push(...piiKeys(toolJsonSchema(t.output, "output")).map((p) => `${t.name} output ${p}`));
    }
    expect(problems).toEqual([]);
    // Контроль чутливості обходу: поле з «address» у суворій схемі знаходиться.
    expect(piiKeys(toolJsonSchema(z.object({ list: z.array(z.object({ shippingAddress: z.string() }).strict()) }).strict(), "output"))).toEqual(["$.list/items.shippingAddress"]);
    expect(piiKeys(toolJsonSchema(z.object({ name: z.string() }).strict(), "output"))).toEqual(["$.name"]);
  });

  it("every data tool output has `results` = links in the documented shapes (app page {url} | resource_link with mimeType)", () => {
    for (const t of DATA_TOOLS) {
      const out = toolJsonSchema(t.output, "output");
      let pages = 0;
      let resources = 0;
      let lists = 0;
      walkSchema(out, (n) => {
        const results = (n.properties as Json | undefined)?.results as Json | undefined;
        if (!results) return;
        lists++;
        expect(results.type, t.name).toBe("array");
        expect(((results.items as Json).anyOf as unknown[]).length, t.name).toBe(2);
        expect(n.required, t.name).toContain("results");
      });
      walkSchema(out, (n, at) => {
        if (isAppPageLink(n)) {
          pages++;
          expect(at, t.name).toMatch(/\.results\/items\/anyOf\[0\]$/);
          expect(n.required, t.name).toEqual(["url"]);
        }
        if (isResourceLink(n)) {
          resources++;
          expect(at, t.name).toMatch(/\.results\/items\/anyOf\[1\]$/);
          // Документація: type, uri, name, mimeType — обов'язкові (Required: Yes).
          expect([...(n.required as string[])].sort(), t.name).toEqual(["mimeType", "name", "type", "uri"]);
        }
      });
      expect(lists, t.name).toBeGreaterThan(0);
      expect(pages, t.name).toBe(lists);
      expect(resources, t.name).toBe(lists);
      // Старої назви масиву посилань немає.
      expect(JSON.stringify(out).includes('"links"'), t.name).toBe(false);
    }
  });

  it("app page link: only {url} with app://app/…; resource link: gid + mimeType of the gid's intent, all fields required", () => {
    const page = (url: string) => appPageLinkSchema.safeParse({ url }).success;
    expect(appLinkUrl("/orders?status=paid&country=DE")).toBe("app://app/orders?status=paid&country=DE");
    expect(page(appLinkUrl("/orders?status=paid&country=DE"))).toBe(true);
    expect(page(appLinkUrl("/"))).toBe(true);
    expect(page("app://app")).toBe(true);
    for (const bad of ["https://evil.example/app/orders", "javascript:alert(1)", "app://demo/orders", "app:/app/orders", "app:app/orders", 'app://app/orders" onclick=', "app://app/orders#x", "app://app/a b"]) {
      expect(page(bad), bad).toBe(false);
    }
    // Форма сторінки — лише url (type/name/mimeType до неї не застосовуються).
    expect(appPageLinkSchema.safeParse({ url: appLinkUrl("/orders"), name: "Orders" }).success).toBe(false);
    expect(appPageLinkSchema.safeParse({ url: appLinkUrl("/orders"), type: "resource_link" }).success).toBe(false);
    expect(() => appLinkUrl("orders")).toThrow(RangeError);

    const SHIP = "00000000-0000-4000-8000-000000000001";
    const res = (v: Record<string, unknown>) => resourceLinkSchema.safeParse({ type: "resource_link", uri: appGid("Shipment", SHIP), name: "Waybill of order #1850", mimeType: "application/shipment", ...v }).success;
    expect(appGid("Shipment", SHIP.toUpperCase())).toBe(`gid://onetunne/Shipment/${SHIP}`);
    expect(res({})).toBe(true);
    expect(RESOURCE_LINK_TYPES).toEqual({ Shipment: "application/shipment" });
    for (const t of Object.values(RESOURCE_LINK_TYPES)) expect(INTENT_TYPES).toContain(t);
    // mimeType обов'язковий і має бути типом наміру саме цього ресурсу.
    expect(resourceLinkSchema.safeParse({ type: "resource_link", uri: appGid("Shipment", SHIP), name: "Waybill" }).success).toBe(false);
    expect(res({ mimeType: "application/invoice" })).toBe(false);
    expect(res({ mimeType: "application/email" })).toBe(false);
    for (const k of ["type", "uri", "name"]) {
      const v: Record<string, unknown> = { type: "resource_link", uri: appGid("Shipment", SHIP), name: "Waybill", mimeType: "application/shipment" };
      delete v[k];
      expect(resourceLinkSchema.safeParse(v).success, k).toBe(false);
    }
    // uri — лише gid наших ресурсів з наміром (app:// — окрема форма {url}).
    for (const bad of [appLinkUrl("/orders"), "gid://shopify/Order/1", `gid://onetunne/Order/${SHIP}`, `gid://onetunne/BulkOperation/${SHIP}`, "gid://onetunne/Shipment/0000000A-0000-4000-8000-00000000000B", "javascript:alert(1)"]) {
      expect(res({ uri: bad }), bad).toBe(false);
    }
    for (const badName of ["<script>", "Олена Петренко", "x".repeat(81), ""]) expect(res({ name: badName }), badName).toBe(false);
    expect(res({ _meta: { status: "created" } })).toBe(false);
    // Елемент results: одна з двох форм, не суміш.
    expect(toolLinkSchema.safeParse({ url: appLinkUrl("/orders") }).success).toBe(true);
    expect(toolLinkSchema.safeParse({ type: "resource_link", uri: appGid("Shipment", SHIP), name: "Waybill", mimeType: "application/shipment" }).success).toBe(true);
    expect(toolLinkSchema.safeParse({ url: appLinkUrl("/orders"), uri: appGid("Shipment", SHIP) }).success).toBe(false);
  });

  it("intent value schemas declare no `required` anywhere; types from Shopify's list; URLs are app routes", () => {
    for (const i of INTENTS) {
      expect(requiredAnywhere(toolJsonSchema(i.value, "input")), i.id).toEqual([]);
      expect(INTENT_TYPES, i.id).toContain(i.type);
      expect(i.url.startsWith("/app/"), i.id).toBe(true);
      expect(i.url.length, i.id).toBeLessThanOrEqual(SIDEKICK_BUDGETS.intentUrlMaxChars);
      expect(appRouteExists(i.url.replace(/^\/app/, "")), i.id).toBe(true);
      // Значення наміру приймає порожній об'єкт (усі поля необов'язкові) і зайві поля канонічного типу.
      expect(i.value.safeParse({}).success, i.id).toBe(true);
      expect(i.value.safeParse({ someCanonicalField: "x" }).success, i.id).toBe(true);
    }
    expect(Object.keys(INTENT_DOCUMENTS).sort()).toEqual([...INTENT_TYPES].sort());
  });

  it("every tool's app page (and the stage-7 routes) exists; the shipment intent page is not mounted in /demo", () => {
    for (const t of COMMAND_TOOLS) expect(appRouteExists(t.appPage), `${t.name} → ${t.appPage}`).toBe(true);
    for (const kind of BULK_PAGE_KINDS) expect(appRouteExists(`/bulk/${kind}`), kind).toBe(true);
    expect(appRouteExists("/operations/00000000-0000-4000-8000-000000000001")).toBe(true);
    expect(appChildren.some((r) => r.path === "sidekick/shipment/:shipmentId")).toBe(true);
    expect(demoChildren.some((r) => r.path?.startsWith("sidekick/"))).toBe(false);
    expect(demoChildren.some((r) => r.path === "bulk/:kind") && demoChildren.some((r) => r.path === "operations/:operationId")).toBe(true);
    // Нові маршрути — до заглушки :section; ресурсний маршрут Sidekick — поза /app і /demo.
    const idx = (name: string) => appChildren.findIndex((r) => r.path === name);
    expect(idx("bulk/:kind")).toBeLessThan(idx(":section"));
    expect(idx("sidekick/shipment/:shipmentId")).toBeLessThan(idx(":section"));
    const top = routesConfig as unknown as RouteEntry[];
    expect(top.find((r) => r.path === "api/sidekick/tools/:tool")?.file).toBe("routes/sidekick-tool.tsx");
  });
});

describe("sources and copied enumerations", () => {
  it("every reused service exists and exports the named symbol (no invented APIs)", () => {
    const problems: string[] = [];
    for (const t of COMMAND_TOOLS) {
      for (const ref of t.source.reuses) {
        const file = path.resolve(ref.module);
        if (!fs.existsSync(file)) {
          problems.push(`${t.name}: missing ${ref.module}`);
          continue;
        }
        const src = fs.readFileSync(file, "utf8");
        const re = new RegExp(`export\\s+(?:async\\s+)?(?:function|const|class|let)\\s+${ref.symbol}\\b|export\\s*\\{[^}]*\\b${ref.symbol}\\b`);
        if (!re.test(src)) problems.push(`${t.name}: ${ref.module} does not export ${ref.symbol}`);
      }
      if (t.source.newQuery) expect(t.source.newQuery.startsWith("app/"), t.name).toBe(true);
      expect(t.source.reuses.length > 0 || Boolean(t.source.newQuery), t.name).toBe(true);
    }
    expect(problems).toEqual([]);
  });

  it("copies of other modules' enumerations are equal to the originals", () => {
    expect([...PROBLEM_CATEGORY_CODES]).toEqual([...PROBLEM_CATEGORIES]);
    expect([...PROBLEM_SOURCE_CODES]).toEqual([...PROBLEM_SOURCES]);
    expect([...PACKING_QUEUE_TAB_CODES]).toEqual([...QUEUE_TABS]);
    expect([...PACKING_STATUS_CODES]).toEqual([...PACKING_STATUSES]);
    expect([...PRODUCTION_BATCH_STATUS_CODES]).toEqual([...PRODUCTION_BATCH_STATUSES]);
    expect([...STOCK_LEVEL_CODES]).toEqual([...STOCK_LEVEL_STATUSES]);
    expect([...STOCK_ALERT_CODES]).toEqual([...STOCK_ALERT_KINDS]);
    expect([...STOCK_TRACKING_CODES]).toEqual([...STOCK_TRACKING_STATES]);
    expect([...MATERIAL_KIND_CODES]).toEqual([...PACKAGING_MATERIAL_KINDS]);
    expect([...MATERIAL_UNIT_CODES]).toEqual([...MATERIAL_UNITS]);
    expect([...SHIPMENT_STATUS_CODES]).toEqual([...shipmentStatusEnum.enumValues]);
    expect([...FINANCE_PERIOD_PRESETS]).toEqual(PERIOD_PRESETS.filter((p) => p !== "custom"));
    expect([...PRODUCTION_STATS_PERIODS]).toEqual([...STATS_PERIODS]);
    expect(Object.fromEntries(PRIORITY_CODES.map((p, i) => [p, i]))).toEqual(ORDER_PRIORITIES);
  });

  it("catalog.ts / limits.ts / types.ts import only zod and import-free domain modules (loadable by the tools.json generator)", () => {
    const allowedLeaves = new Set(["zod"]);
    const seen = new Set<string>();
    const problems: string[] = [];
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = fs.readFileSync(file, "utf8");
      for (const m of src.matchAll(/^\s*import\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms)) {
        const typeOnly = Boolean(m[1]);
        const spec = m[2]!;
        if (allowedLeaves.has(spec)) continue;
        if (!spec.startsWith(".")) {
          problems.push(`${path.relative(".", file)} imports ${spec}`);
          continue;
        }
        if (/\.server(\.|$)/.test(spec) || /\/(db|server|pages|routes|components|ui)\//.test(spec)) problems.push(`${path.relative(".", file)} imports ${spec}`);
        if (typeOnly) continue;
        visit(path.resolve(path.dirname(file), `${spec}.ts`));
      }
    };
    for (const f of ["catalog.ts", "limits.ts", "types.ts"]) visit(path.resolve("app/modules/commands", f));
    expect(problems).toEqual([]);
    expect([...seen].map((f) => path.relative(".", f)).sort()).toEqual(
      ["app/domain/finance.ts", "app/domain/order-status.ts", "app/domain/permissions.ts", "app/modules/commands/catalog.ts", "app/modules/commands/limits.ts", "app/modules/commands/types.ts"].sort(),
    );
  });
});

describe("bulk-operation contracts", () => {
  it("state machine: from previewed every status is reachable; terminal statuses have no exits; one active per kind = queued|running", () => {
    const reach = new Set<BulkStatus>(["previewed"]);
    for (let changed = true; changed; ) {
      changed = false;
      for (const s of [...reach]) for (const n of BULK_TRANSITIONS[s]) if (!reach.has(n)) reach.add(n), (changed = true);
    }
    expect([...reach].sort()).toEqual([...BULK_STATUSES].sort());
    for (const s of BULK_TERMINAL_STATUSES) expect(BULK_TRANSITIONS[s], s).toEqual([]);
    for (const s of BULK_STATUSES) if (!(BULK_TERMINAL_STATUSES as readonly string[]).includes(s)) expect(BULK_TRANSITIONS[s].length, s).toBeGreaterThan(0);
    expect([...BULK_ACTIVE_STATUSES]).toEqual(["queued", "running"]);
    expect(BULK_TRANSITIONS.previewed).toEqual(["queued", "cancelled", "expired"]);
  });

  it("kind permissions are real, never owner-only, and the default staff role can run every kind", () => {
    expect(Object.keys(BULK_KIND_PERMISSIONS).sort()).toEqual([...BULK_PAGE_KINDS].sort());
    for (const [kind, perms] of Object.entries(BULK_KIND_PERMISSIONS)) {
      for (const p of perms) {
        expect(PERMISSIONS, kind).toContain(p);
        expect(OWNER_ONLY_PERMISSIONS, kind).not.toContain(p);
      }
    }
    for (const k of BULK_KINDS) expect(BULK_KIND_PERMISSIONS[k], k).toContain("orders.bulk");
  });

  it("the largest filter fits the 500-character intent URL; query ↔ filter round-trips; invalid values are refused", () => {
    const numbers = Array.from({ length: BULK_FILTER_MAX_ORDER_NUMBERS }, (_, i) => `#${9_999_900 + i}`);
    const max: BulkFilter = bulkFilterSchema.parse({
      status: ["awaiting_review", "needs_correction", "waybill_created", "awaiting_picking", "delivery_problem"],
      country: "de",
      orderNumbers: numbers,
      problemCategory: "warehouse",
      placedFrom: "2026-11-01",
      placedTo: "2026-11-30",
      priority: "urgent",
      delay: "waiting_handover",
    });
    const longestPath = `/app/bulk/${[...BULK_PAGE_KINDS].sort((a, b) => b.length - a.length)[0]}`;
    const url = `${longestPath}?${bulkFilterToQuery(max)}`;
    expect(url.length, url).toBeLessThanOrEqual(SIDEKICK_BUDGETS.intentUrlMaxChars);
    expect(appPageLinkSchema.safeParse({ url: `app://${url.slice(1)}` }).success).toBe(true);
    const back = bulkFilterFromQuery(new URLSearchParams(bulkFilterToQuery(max)));
    expect(back).toEqual({ ok: true, filter: { ...max, country: "DE" } });
    expect(bulkFilterToQuery({ orderNumbers: ["1850", "#1851"] })).toBe("orders=1850,1851");
    expect(bulkFilterFromQuery(new URLSearchParams("orders=1850,1851"))).toEqual({ ok: true, filter: { orderNumbers: ["#1850", "#1851"] } });
    expect(bulkFilterFromQuery(new URLSearchParams(""))).toEqual({ ok: true, filter: {} });
    for (const bad of ["status=shipped", "country=DEU", "from=2026-1-1", "priority=asap", `orders=${Array.from({ length: 21 }, (_, i) => 1000 + i).join(",")}`, "category=name"]) {
      expect(bulkFilterFromQuery(new URLSearchParams(bad)), bad).toEqual({ ok: false });
    }
    expect(normalizeOrderNumber(" 1850 ")).toBe("#1850");
    expect(normalizeOrderNumber("OT-1850")).toBe("OT-1850");
    expect(bulkFilterSchema.safeParse({ unknown: 1 }).success).toBe(false);
  });

  it("bulkIdsSha256: lower-case, de-duplicated, sorted, joined by \\n, SHA-256 hex", () => {
    const a = "00000000-0000-4000-8000-00000000000A";
    const b = "00000000-0000-4000-8000-000000000001";
    const expected = createHash("sha256").update(`${b}\n${a.toLowerCase()}`, "utf8").digest("hex");
    expect(bulkIdsSha256([a, b, a.toLowerCase()])).toBe(expected);
    expect(bulkIdsSha256([b, a])).toBe(expected);
    expect(bulkIdsSha256([b])).not.toBe(expected);
    expect(bulkIdsSha256([a, b])).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("response budget: realistic largest answers fit 8 000 characters (list limits agree with the budget)", () => {
  const L = RESPONSE_LIST_LIMITS;
  const ON = (i: number) => `#${1_000_000 + i}`;
  const CODE = "PRODUCT_CUSTOMS_DESCRIPTION_MISSING"; // найдовший наявний код проблеми (35)
  const TITLE = "T".repeat(RESPONSE_TITLE_MAX_CHARS);
  // Найбільші посилання: сторінки з довгим рядком запиту + посилання-ресурс (найдовший підпис).
  const link = (i: number) => ({ url: appLinkUrl(`/bulk/shipments.refresh_tracking?status=awaiting_review,needs_correction,waybill_created&country=DE&orders=${Array.from({ length: 20 }, (_, j) => 9_999_900 + j + i).join(",")}`) });
  const results = [
    ...Array.from({ length: L.links - 1 }, (_, i) => link(i)),
    { type: "resource_link" as const, uri: appGid("Shipment", "00000000-0000-4000-8000-000000000002"), name: `Waybill of order ${"#".concat("9".repeat(31))}`, mimeType: "application/shipment" as const },
  ];
  const fits = (tool: string, value: unknown) => {
    const t = commandToolByName(tool)!;
    const parsed = t.output.safeParse(value);
    expect(parsed.success, `${tool}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues.slice(0, 3))}`).toBe(true);
    const chars = JSON.stringify(value).length;
    expect(chars, `${tool}: ${chars} chars`).toBeLessThanOrEqual(SIDEKICK_BUDGETS.responseMaxChars);
  };

  it("ot_orders_find, ot_order_status, ot_problems_summary, ot_bulk_candidates", () => {
    fits("ot_orders_find", {
      total: 4321,
      returned: L.orders,
      truncated: true,
      orders: Array.from({ length: L.orders }, (_, i) => ({
        orderNumber: ON(i),
        status: "awaiting_review",
        countryCode: "DE",
        placedOn: "2026-12-01",
        priority: "urgent",
        waybill: "needs_review",
        openProblems: 12,
        problemCodes: Array.from({ length: L.orderRowProblemCodes }, () => CODE),
        delay: "waiting_waybill",
      })),
      results,
    });
    fits("ot_order_status", {
      orderNumber: ON(1),
      orderId: "00000000-0000-4000-8000-000000000001",
      status: "needs_correction",
      countryCode: "DE",
      placedOn: "2026-12-01",
      priority: "normal",
      automationPaused: false,
      shopifyLinesPending: false,
      items: Array.from({ length: L.orderItems }, () => ({ sku: "OT-HOLDER-BLACK-XL-0001", title: TITLE, variant: "Black / XL / Left-hand", quantity: 3 })),
      itemsTotal: 40,
      problems: Array.from({ length: L.orderProblems }, () => ({ code: CODE, severity: "warning", category: "customs", source: "validation", field: "shipping.postalCode", hasSuggestion: true })),
      problemsTotal: 30,
      shipment: { shipmentId: "00000000-0000-4000-8000-000000000002", state: "created", carrierCode: "nova_post", mode: "live", trackingStatus: "in_transit", handedOver: true, delivered: false, createdOn: "2026-12-01" },
      packing: { status: "packed" },
      available: { createWaybill: false, reissue: true, cancelWaybill: true, editData: false, acceptSuggestions: true },
      results,
    });
    fits("ot_problems_summary", {
      totalOpen: 999,
      orders: 400,
      byCategory: PROBLEM_CATEGORY_CODES.map((category) => ({ category, count: 100 })),
      groups: Array.from({ length: L.problemGroups }, (_, i) => ({ code: CODE, category: "customs", source: "validation", severity: "warning", count: 120, orders: 110, withSuggestion: 10, sampleOrderNumbers: Array.from({ length: L.groupSamples }, (_, j) => ON(i * 10 + j)) })),
      truncated: true,
      results,
    });
    fits("ot_bulk_candidates", {
      kind: "waybills.create",
      matched: 999,
      ready: 600,
      blocked: 399,
      overLimit: 100,
      sampleReadyOrderNumbers: Array.from({ length: L.sampleOrderNumbers }, (_, i) => ON(i)),
      blockedByReason: Array.from({ length: L.reasonGroups }, (_, i) => ({ code: `blocked.shopify_lines_pending_${i}`, count: 20, sampleOrderNumbers: Array.from({ length: L.groupSamples }, (_, j) => ON(j)) })),
      allowed: false,
      missingPermissions: ["orders.bulk", "waybills.create"],
      parts: null,
      scanTruncated: true,
      results,
    });
  });

  it("ot_stock (low, item), ot_production_status, ot_restock_recommendations, ot_finance_breakdown (partners), ot_help", () => {
    const line = { sku: "OT-HOLDER-BLACK-XL-0001", title: TITLE, variant: "Black / XL / Left-hand", onHand: 100000, reserved: 10000, available: 90000, defective: 1000, inProduction: 5000, threshold: 50, status: "low" };
    fits("ot_stock", { mode: "low", total: 300, truncated: true, items: Array.from({ length: L.stockItems }, () => line), results });
    fits("ot_stock", {
      mode: "item",
      total: 12,
      truncated: true,
      matches: Array.from({ length: L.stockMatches }, () => ({ ...line, barcode: "4820000000000", model: "Holder Pro", color: "Black", tracking: "opened", planned: 300, nextReadyDate: "2026-12-20" })),
      results,
    });
    fits("ot_production_status", {
      batch: {
        batchNumber: "PB-2026-0001",
        title: TITLE,
        status: "partially_received",
        plannedReadyDate: "2026-12-20",
        overdue: true,
        ordered: 5000,
        received: 3000,
        defective: 20,
        remaining: 1980,
        inProduction: 1980,
        receipts: 4,
        lastReceiptAt: "2026-12-01T10:00:00.000Z",
        linesTotal: 40,
        lines: Array.from({ length: L.batchLines }, () => ({ sku: "OT-HOLDER-BLACK-XL-0001", title: TITLE, variant: "Black / XL", ordered: 500, received: 300, defective: 2, remaining: 198 })),
      },
      batches: [],
      total: 1,
      truncated: false,
      results,
    });
    fits("ot_restock_recommendations", {
      settings: { productionLeadDays: 30, targetCoverDays: 60, batchRounding: 50 },
      total: 80,
      truncated: true,
      items: Array.from({ length: L.recommendations }, () => ({ sku: "OT-HOLDER-BLACK-XL-0001", title: TITLE, variant: "Black / XL", quantity: 1500, salesPerDay30: 12.34, salesPerDay: 11.5, available: 120, inProduction: 300, planned: 0, coverDays: 9.5, stockOutDate: "2026-12-11" })),
      results,
    });
    fits("ot_finance_breakdown", {
      dimension: "partners",
      result: {
        kind: "finance_partners",
        period: { from: "2026-01-01", to: "2026-12-31" },
        currency: "UAH",
        total: 45,
        truncated: true,
        partners: Array.from({ length: L.financePartners }, (_, i) => ({ code: `PARTNERCODE${i}`, orders: 1200, finalOrders: 1100, profitFact: "1234567.89", margin: "23.45", unconvertedOrders: 3 })),
      },
      results,
    });
    fits("ot_help", {
      total: 12,
      articles: Array.from({ length: L.helpArticles }, (_, i) => ({ slug: `waybill-reissue-${i}`, title: TITLE, summary: "s".repeat(600), language: "uk", topic: "waybills" })),
      results,
    });
  });

  it("finance pass-through schemas accept the real result shapes (null stays null, states preserved)", () => {
    fits("ot_finance_summary", {
      result: {
        kind: "finance_summary",
        period: { from: "2026-11-01", to: "2026-11-30" },
        currency: "UAH",
        profitLabel: "profit_after_recorded_costs",
        turnover: "123456.78",
        refunds: "-1200.00",
        netRevenue: "122256.78",
        profitFact: null,
        profitForecast: "15000.00",
        coverage: { orders: 120, final: 100, preliminary: 15, incomplete: 5 },
        missing: [{ component: "shipping_cost", orders: 5 }],
        unconverted: [],
        includesTestOrders: false,
        snapshotMonths: [],
        compare: null,
      },
      results,
    });
    fits("ot_finance_order", {
      result: {
        kind: "finance_order",
        orderNumber: "#1850",
        currency: "UAH",
        state: "recognized",
        profitState: "preliminary",
        recognizedOn: "2026-11-05",
        needsReview: false,
        profitKind: "forecast",
        profit: "512.30",
        margin: "21.40",
        netRevenue: "2394.00",
        components: [{ component: "shipping_cost", state: "forecast", reason: null }],
        missing: [],
        unconverted: 0,
        openDiscrepancies: 0,
      },
      results,
    });
    // Відсутня сума — null, а не 0; рядок суми не стає числом.
    const summary = commandToolByName("ot_finance_summary")!.output;
    expect(summary.safeParse({ result: { profitFact: 0 }, results: [] }).success).toBe(false);
  });
});
