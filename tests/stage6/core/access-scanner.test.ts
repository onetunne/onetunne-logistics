/**
 * Етап 6 (WP0): доступ до фінансів (F8, §14.1) і тест-сканер:
 * - requireFinance = дозвіл + роль owner (підроблений актор із дозволом, але роллю staff → 403);
 * - finance.manage — лише власник (OWNER_ONLY, не делегується), підписи uk/en;
 * - pages/routes/команди/інструменти ШІ не імпортують внутрішніх функцій проведення;
 * - фінансові модулі не імпортують normalizeAmount (він підміняє пошкоджену суму нулем, F4).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  DELEGABLE_PERMISSIONS,
  ForbiddenError,
  OWNER_ONLY_PERMISSIONS,
  PERMISSIONS,
  SYSTEM_ACTOR,
  makeActor,
  resolvePermissions,
  staffOverridesFromSelection,
  type Actor,
} from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { canFinance, financeFieldOrNull, requireFinance, requireFinanceOr403 } from "~/modules/finance/core/access.server";
import { INTERNAL_JOB_MODULES, INTERNAL_ONLY_MODULES, INTERNAL_POSTING_FUNCTIONS } from "~/modules/finance/core/contracts";
import { OWNER, STAFF } from "../../helpers";

/** Підроблений актор: дозволи фінансів у наборі, але роль staff (обхід resolvePermissions). */
const FORGED: Actor = { ...STAFF, id: "forged", permissions: new Set([...STAFF.permissions, "finance.view", "finance.manage"]) };

describe("finance permissions", () => {
  it("finance.manage exists, is owner-only, never delegable, labelled uk/en; SYSTEM_ACTOR has both", () => {
    expect(PERMISSIONS).toContain("finance.manage");
    expect(OWNER_ONLY_PERMISSIONS).toEqual(expect.arrayContaining(["finance.view", "finance.manage"]));
    expect(DELEGABLE_PERMISSIONS).not.toContain("finance.manage");
    expect(resolvePermissions("staff", { grant: ["finance.manage", "finance.view"] }).has("finance.manage")).toBe(false);
    expect(staffOverridesFromSelection(["finance.manage"])).toEqual({ ok: false, rejected: ["finance.manage"] });
    for (const l of ["uk", "en"] as const) expect(DICTIONARIES[l]["permission.finance.manage"]).toBeTruthy();
    expect(SYSTEM_ACTOR.permissions.has("finance.view") && SYSTEM_ACTOR.permissions.has("finance.manage")).toBe(true);
    expect(canFinance(SYSTEM_ACTOR, "manage")).toBe(true);
  });

  it("requireFinance = permission AND role owner (a forged staff actor with finance permissions is refused)", async () => {
    expect(() => requireFinance({ actor: OWNER }, "view")).not.toThrow();
    expect(() => requireFinance({ actor: OWNER }, "manage")).not.toThrow();
    for (const actor of [STAFF, FORGED]) {
      for (const level of ["view", "manage"] as const) {
        expect(() => requireFinance({ actor }, level)).toThrow(ForbiddenError);
        expect(canFinance(actor, level)).toBe(false);
      }
    }
    const ownerWithoutManage = makeActor({ id: "o2", displayName: "O2", role: "owner" });
    expect(canFinance(ownerWithoutManage, "manage")).toBe(true);
    // Loader: 403-відповідь, не переадресація.
    try {
      requireFinanceOr403({ actor: FORGED }, "view");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(Response);
      expect((e as Response).status).toBe(403);
    }
    expect(await financeFieldOrNull({ actor: STAFF }, async () => ({ profit: "1.00" }))).toBeNull();
    expect(await financeFieldOrNull({ actor: FORGED }, async () => ({ profit: "1.00" }))).toBeNull();
    expect(await financeFieldOrNull({ actor: OWNER }, async () => ({ profit: "1.00" }))).toEqual({ profit: "1.00" });
  });
});

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : /\.(tsx?|mjs)$/.test(e.name) ? [p] : [];
  });
}

const ROOT = path.resolve(".");
const APP = path.join(ROOT, "app");
const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");
const SOURCE_EXTS = [".ts", ".tsx", ".mjs", ".js"];

/**
 * Специфікатор імпорту → ідентичність модуля: шлях від кореня без розширення (`app/modules/finance/core/entries.server`);
 * `~/…`, відносні шляхи, з `.ts`/`.tsx`/`.js` чи без, каталог → його index. Пакет npm → null.
 */
function resolveModule(spec: string, fromFile: string): string | null {
  let abs: string;
  if (spec.startsWith("~/")) abs = path.join(APP, spec.slice(2));
  else if (spec.startsWith("./") || spec.startsWith("../")) abs = path.resolve(path.dirname(fromFile), spec);
  else return null;
  abs = abs.replace(/\.(?:tsx?|mjs|js)$/, "");
  const isFile = SOURCE_EXTS.some((e) => fs.existsSync(abs + e));
  if (!isFile && SOURCE_EXTS.some((e) => fs.existsSync(path.join(abs, `index${e}`)))) abs = path.join(abs, "index");
  return rel(abs);
}
/** Ідентичність модуля з шляху `~/…` контракту. */
const moduleIdOf = (spec: string) => rel(path.join(APP, spec.replace(/^~\//, "")));
const fileModuleId = (file: string) => rel(file).replace(/\.(?:tsx?|mjs|js)$/, "").replace(/\/index$/, "");

type ImportKind = "named" | "namespace" | "default" | "dynamic" | "side-effect" | "reexport-all" | "reexport-named";
interface ImportRef {
  kind: ImportKind;
  /** Імпортовані (оригінальні) назви для named / reexport-named; для інших — []. */
  names: string[];
  /** Локальні назви (для `* as X` — X), щоб шукати `X.<назва>`. */
  locals: string[];
  from: string;
}

/** Імпорти й реекспорти файла: статичні, `import * as`, типові, побічні, `export * from`, динамічні `import()`. */
function importsOf(src: string): ImportRef[] {
  const out: ImportRef[] = [];
  // Лише коментарі з початку рядка (JSDoc, `// …`): рядки на кшталт "app/**/*.ts" у коді не зрізаються.
  const code = src.replace(/(^|\n)[ \t]*\/\*[\s\S]*?\*\//g, "$1").replace(/^[ \t]*\/\/.*$/gm, "");
  for (const m of code.matchAll(/\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g)) {
    const clause = m[1]!.trim();
    const from = m[2]!;
    const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
    if (ns) out.push({ kind: "namespace", names: [], locals: [ns[1]!], from });
    const braces = /\{([\s\S]*)\}/.exec(clause);
    if (braces) {
      const specs = braces[1]!.split(",").map((x) => x.trim().replace(/^type\s+/, "")).filter(Boolean);
      out.push({
        kind: "named",
        names: specs.map((x) => x.split(/\s+as\s+/)[0]!.trim()),
        locals: specs.map((x) => (x.split(/\s+as\s+/)[1] ?? x).trim()),
        from,
      });
    }
    const def = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause);
    if (def && def[1] !== "type") out.push({ kind: "default", names: [], locals: [def[1]!], from });
  }
  for (const m of code.matchAll(/\bimport\s+["']([^"']+)["']/g)) out.push({ kind: "side-effect", names: [], locals: [], from: m[1]! });
  for (const m of code.matchAll(/\bexport\s+(?:type\s+)?\*\s*(?:as\s+[A-Za-z_$][\w$]*\s*)?from\s+["']([^"']+)["']/g)) {
    out.push({ kind: "reexport-all", names: [], locals: [], from: m[1]! });
  }
  for (const m of code.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}\s*from\s+["']([^"']+)["']/g)) {
    const specs = m[1]!.split(",").map((x) => x.trim().replace(/^type\s+/, "")).filter(Boolean);
    out.push({
      kind: "reexport-named",
      names: specs.map((x) => x.split(/\s+as\s+/)[0]!.trim()),
      locals: specs.map((x) => (x.split(/\s+as\s+/)[1] ?? x).trim()),
      from: m[2]!,
    });
  }
  for (const m of code.matchAll(/\bimport\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) out.push({ kind: "dynamic", names: [], locals: [], from: m[1]! });
  return out;
}

/** Назви значень, які модуль експортує власним визначенням (`export [async] function|const|let|class X`). */
function valueExportsOf(src: string): string[] {
  return [...src.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]!);
}

const INTERNAL_NAMES = new Set(Object.keys(INTERNAL_POSTING_FUNCTIONS));
/** Суто внутрішні модулі: INTERNAL_ONLY_MODULES + модулі завдань пакетів (INTERNAL_JOB_MODULES). */
const ALL_INTERNAL_ONLY: readonly string[] = [...INTERNAL_ONLY_MODULES, ...INTERNAL_JOB_MODULES];
const INTERNAL_ONLY = new Set<string>(ALL_INTERNAL_ONLY.map(moduleIdOf));

/**
 * Які внутрішні функції «відкриває» кожен модуль app/: визначення з INTERNAL_POSTING_FUNCTIONS (точні модулі) +
 * реекспорти (`export { x as y } from`, `export * from`) — транзитивно (нерухома точка).
 */
function exposureMap(files: readonly string[]): Map<string, Map<string, string>> {
  /** модуль → (назва, під якою відкрито → внутрішня функція). */
  const exposed = new Map<string, Map<string, string>>();
  const add = (mod: string, as: string, fn: string) => {
    const m = exposed.get(mod) ?? new Map<string, string>();
    if (m.get(as) === fn) return false;
    m.set(as, fn);
    exposed.set(mod, m);
    return true;
  };
  for (const [fn, spec] of Object.entries(INTERNAL_POSTING_FUNCTIONS)) add(moduleIdOf(spec), fn, fn);
  // Суто внутрішній модуль «відкриває» ВСІ свої значення (функції, константи, класи): їх реекспорт публічним модулем —
  // такий самий обхід F8, як і реекспорт функції з переліку.
  for (const spec of ALL_INTERNAL_ONLY) {
    const id = moduleIdOf(spec);
    const file = SOURCE_EXTS.map((e) => path.join(ROOT, id + e)).find((f) => fs.existsSync(f));
    if (!file) continue;
    for (const name of valueExportsOf(fs.readFileSync(file, "utf8"))) add(id, name, name);
  }
  const reexports = files.map((f) => ({ id: fileModuleId(f), file: f, refs: importsOf(fs.readFileSync(f, "utf8")).filter((r) => r.kind.startsWith("reexport")) }));
  for (let changed = true; changed; ) {
    changed = false;
    for (const { id, file, refs } of reexports) {
      for (const r of refs) {
        const target = resolveModule(r.from, file);
        const src = target ? exposed.get(target) : undefined;
        if (!src) continue;
        if (r.kind === "reexport-all") for (const [as, fn] of src) changed = add(id, as, fn) || changed;
        else r.names.forEach((n, i) => {
          const fn = src.get(n);
          if (fn) changed = add(id, r.locals[i]!, fn) || changed;
        });
      }
    }
  }
  return exposed;
}

/** Порушення F8 у файлі захищеної поверхні (чиста функція: шлях файла, вихідний код, карта відкритих функцій). */
function violationsIn(file: string, src: string, exposed: Map<string, Map<string, string>>): string[] {
  const out: string[] = [];
  for (const imp of importsOf(src)) {
    const target = resolveModule(imp.from, file);
    const opens = target ? exposed.get(target) : undefined;
    if (target && INTERNAL_ONLY.has(target)) {
      out.push(`${imp.kind} import of internal-only module ${target}`);
      continue;
    }
    if (imp.kind === "named" || imp.kind === "reexport-named") {
      for (const n of imp.names) if (INTERNAL_NAMES.has(n) || opens?.has(n)) out.push(`${n} from ${imp.from}`);
      continue;
    }
    if (opens && opens.size > 0) {
      // Простір імен / типовий / динамічний / export * модуля, що відкриває внутрішню функцію (змішаний модуль).
      out.push(`${imp.kind} import of ${target} (exposes ${[...opens.keys()].sort().join(", ")})`);
    }
  }
  return out;
}

/** Поверхні, яким заборонено внутрішні функції проведення (§14.1). */
const GUARDED_FILES = [
  ...walk(path.resolve("app/pages")),
  ...walk(path.resolve("app/routes")),
  path.resolve("app/modules/assistant/tools.server.ts"),
  path.resolve("app/modules/warehouse/commands.server.ts"),
  ...walk(path.resolve("app/modules/finance-reports")).filter((f) => /commands?\.server\.ts$/.test(f)),
  // Етап 7: шар команд Sidekick/Telegram — лише читання, внутрішні функції запису недоступні.
  ...walk(path.resolve("app/modules/commands")),
  // Етап 8: бот (ядро месенджера й транспорт Telegram) — лише публічні сервіси фінансів (docs/stage8-design.md §3).
  ...walk(path.resolve("app/modules/messenger")),
  ...walk(path.resolve("app/modules/telegram")),
  ...walk(path.resolve("app/integrations/telegram")),
].filter((f) => fs.existsSync(f));

const APP_FILES = walk(APP);
const EXPOSED = exposureMap(APP_FILES);

describe("scanner: internal posting functions stay internal (F8)", () => {
  it("finds the guarded surfaces", () => {
    expect(GUARDED_FILES.some((f) => f.endsWith(path.join("pages", "finance.tsx")))).toBe(true);
    expect(GUARDED_FILES.some((f) => f.endsWith("tools.server.ts"))).toBe(true);
    expect(GUARDED_FILES.length).toBeGreaterThan(40);
  });

  it("every internal function has an EXACT module (a file, not a directory) that defines it once it exists", () => {
    for (const [fn, spec] of Object.entries(INTERNAL_POSTING_FUNCTIONS)) {
      const id = moduleIdOf(spec);
      expect(fs.existsSync(path.join(ROOT, id)) && fs.statSync(path.join(ROOT, id)).isDirectory(), `${fn}: ${spec} is a directory`).toBe(false);
      const file = SOURCE_EXTS.map((e) => path.join(ROOT, id + e)).find((f) => fs.existsSync(f));
      expect(file, `${fn}: ${spec} exists`).toBeTruthy();
      expect(fs.readFileSync(file!, "utf8"), `${fn} is defined in ${spec}`).toMatch(new RegExp(`export\\s+(?:async\\s+)?(?:function|const)\\s+${fn}\\b`));
    }
    for (const spec of INTERNAL_ONLY_MODULES) expect(Object.values(INTERNAL_POSTING_FUNCTIONS), spec).toContain(spec);
  });

  it("every package job module of the finance registry is internal-only (INTERNAL_JOB_MODULES = the modules jobs.server.ts assembles)", () => {
    const registry = fs.readFileSync(path.join(APP, "modules/finance/jobs.server.ts"), "utf8");
    const assembled = [...registry.matchAll(/import \* as \w+ from "(~\/modules\/[\w/-]+\/jobs\.server)"/g)].map((m) => m[1]!).sort();
    expect(assembled.length).toBeGreaterThanOrEqual(5);
    expect([...INTERNAL_JOB_MODULES].sort()).toEqual(assembled);
    for (const spec of INTERNAL_JOB_MODULES) {
      const file = SOURCE_EXTS.map((e) => path.join(ROOT, moduleIdOf(spec) + e)).find((f) => fs.existsSync(f));
      expect(file, spec).toBeTruthy();
      expect(valueExportsOf(fs.readFileSync(file!, "utf8")), spec).toEqual(expect.arrayContaining(["handlers", "ensureSchedules"]));
    }
    // Агрегатор реєстру — теж суто внутрішній (обробники від SYSTEM_ACTOR).
    expect(INTERNAL_ONLY.has("app/modules/finance/jobs.server")).toBe(true);
    // Назви, імена й таймінги завдань (без логіки) — публічні.
    expect(INTERNAL_ONLY.has("app/modules/finance/jobs")).toBe(false);
  });

  it("no page, route, command or AI tool imports an internal posting function or module", () => {
    const offenders: string[] = [];
    for (const file of GUARDED_FILES) for (const v of violationsIn(file, fs.readFileSync(file, "utf8"), EXPOSED)) offenders.push(`${rel(file)}: ${v}`);
    expect(offenders).toEqual([]);
  });

  it("the scanner catches named, aliased, relative, namespace, dynamic, side-effect and re-exported violations (self-check)", () => {
    const page = path.join(APP, "pages", "_scanner_sample.tsx");
    const caught = (src: string, exposed = EXPOSED) => violationsIn(page, src, exposed).length > 0;
    // іменований, з .ts, з псевдонімом
    expect(caught(`import { postEntries } from "~/modules/finance/core/entries.server.ts";`)).toBe(true);
    expect(caught(`import { repostEntries as rp } from "~/modules/finance/core/entries.server";`)).toBe(true);
    // (B) відносний шлях до суто внутрішнього модуля
    expect(caught(`import * as entries from "../modules/finance/core/entries.server";\nawait entries.postEntries(tx, a, []);`)).toBe(true);
    expect(caught(`import type { EntryInput } from "../modules/finance/core/entries.server";`)).toBe(true);
    // (A) простір імен змішаного модуля (openDiscrepancy поруч із публічними сервісами)
    expect(caught(`import * as disc from "~/modules/finance/core/discrepancies.server";\nawait disc.openDiscrepancy(db, a, x);`)).toBe(true);
    expect(caught(`const m = await import("~/modules/finance/core/discrepancies.server");`)).toBe(true);
    expect(caught(`const x = await import("~/modules/order-finance/sync.server");`)).toBe(true);
    expect(caught(`import "~/modules/costing/hook.server";`)).toBe(true);
    expect(caught(`export * from "~/modules/returns/sync.server";`)).toBe(true);
    expect(caught(`export { revalueBatchLines } from "../modules/costing/revalue.server";`)).toBe(true);
    // реекспорт через проміжний модуль (транзитивно)
    const viaHelper = new Map(EXPOSED);
    viaHelper.set("app/modules/helpers/finance-bridge", new Map([["post", "postEntries"]]));
    expect(caught(`import { post } from "~/modules/helpers/finance-bridge";`, viaHelper)).toBe(true);
    expect(caught(`import * as bridge from "~/modules/helpers/finance-bridge";`, viaHelper)).toBe(true);
    // дозволено: публічні сервіси змішаного модуля за назвою; модулі без внутрішніх функцій
    expect(caught(`import { listDiscrepancies, resolveDiscrepancy } from "~/modules/finance/core/discrepancies.server";`)).toBe(false);
    expect(caught(`import { requireFinanceOr403 } from "../modules/finance/core/access.server";`)).toBe(false);
    expect(caught(`import * as access from "~/modules/finance/core/access.server";`)).toBe(false);
    // коментарі не рахуються
    expect(caught(`// import { postEntries } from "~/modules/finance/core/entries.server";`)).toBe(false);
  });

  it("job modules and job/internal helpers of mixed modules are caught (named, namespace, dynamic, re-export); owner services of the same modules are allowed (self-check)", () => {
    const page = path.join(APP, "pages", "_scanner_sample.tsx");
    const caught = (src: string) => violationsIn(page, src, EXPOSED).length > 0;
    // Модулі завдань пакетів і агрегатор реєстру.
    expect(caught(`import { handlers } from "~/modules/expenses/jobs.server";`)).toBe(true);
    expect(caught(`import * as j from "~/modules/expenses/jobs.server";`)).toBe(true);
    expect(caught(`const j = await import("~/modules/expenses/jobs.server");`)).toBe(true);
    expect(caught(`import type { FinanceJobModule } from "../modules/expenses/jobs.server";`)).toBe(true);
    expect(caught(`import * as fj from "~/modules/finance-sync/jobs.server";`)).toBe(true);
    expect(caught(`import { enqueueValuationPending, handlers } from "~/modules/costing/jobs.server";`)).toBe(true);
    expect(caught(`import { ensureSchedules } from "~/modules/fx/jobs.server.ts";`)).toBe(true);
    expect(caught(`import "~/modules/finance-reports/jobs.server";`)).toBe(true);
    expect(caught(`import { createFinanceJobHandlers } from "~/modules/finance/jobs.server";`)).toBe(true);
    expect(caught(`export { handlers as h } from "~/modules/expenses/jobs.server";`)).toBe(true);
    // Внутрішні помічники змішаних модулів (постановка завантажень НБУ, скидання довантаження, суми без актора).
    expect(caught(`import { restartFinanceBackfill } from "~/modules/finance-sync/backfill-status.server";`)).toBe(true);
    expect(caught(`import { runFxFetchScheduled, enqueueFxFetch, scheduleFxChain } from "~/modules/fx/nbu-fetch.server";`)).toBe(true);
    expect(caught(`import { loadOrderEvents, loadPartnerEvents } from "~/modules/partners/events.server";`)).toBe(true);
    expect(caught(`import { eventActiveSql } from "~/modules/partners/events.server";`)).toBe(true);
    expect(caught(`import { loadFeeRules } from "~/modules/expenses/fee-rules.server";`)).toBe(true);
    expect(caught(`import { enqueueFinanceOrderSync } from "~/modules/finance-sync/schedule.server";`)).toBe(true);
    expect(caught(`import { writeFinanceChange } from "~/modules/finance/core/change-log.server";`)).toBe(true);
    expect(caught(`import { resetStoresForDemo } from "~/modules/finance/core/store.server";`)).toBe(true);
    expect(caught(`import { enqueueOrHoldReallocation } from "~/modules/expenses/reallocation.server";`)).toBe(true);
    expect(caught(`import * as nbu from "~/modules/fx/nbu-fetch.server";`)).toBe(true);
    expect(caught(`import * as fees from "~/modules/expenses/fee-rules.server";`)).toBe(true);
    // Дозволено: сервіси власника тих самих змішаних модулів за назвою; публічні назви завдань.
    expect(caught(`import { requestNbuBackfill, requestNbuFetch, setNbuEnabled } from "~/modules/fx/nbu-fetch.server";`)).toBe(false);
    expect(caught(`import { endFeeRule, listFeeRules, saveFeeRule } from "~/modules/expenses/fee-rules.server";`)).toBe(false);
    expect(caught(`import { countOrdersWithoutFacts } from "~/modules/finance-sync/backfill-status.server";`)).toBe(false);
    expect(caught(`import { listFinanceChanges } from "~/modules/finance/core/change-log.server";`)).toBe(false);
    expect(caught(`import { getDefaultStore } from "~/modules/finance/core/store.server";`)).toBe(false);
    expect(caught(`import { FINANCE_JOB, financeJobDedupe } from "~/modules/finance/jobs";`)).toBe(false);
  });

  it("WP4 (CI2): order-finance sync / facts / forecast internals are caught; its owner services and pure modules are allowed (self-check)", () => {
    const page = path.join(APP, "pages", "_scanner_sample.tsx");
    const caught = (src: string) => violationsIn(page, src, EXPOSED).length > 0;
    for (const [name, mod] of [
      ["syncOrderFinance", "sync.server"],
      ["syncOrderFinanceAt", "sync.server"],
      ["syncOrderFinanceMany", "sync.server"],
      ["rebuildOrderFinanceForDemo", "sync.server"],
      ["COMPONENT_CATEGORIES", "sync.server"],
      ["loadOrderFinanceFacts", "facts.server"],
      ["loadManagedEntries", "facts.server"],
      ["loadOrderEntryTotals", "facts.server"],
      ["ORDER_FINANCE_SOURCE_TYPES", "facts.server"],
      ["countryAverageForecast", "forecast.server"],
      ["ownerTableForecast", "forecast.server"],
      ["shippingForecastChain", "forecast.server"],
      ["freezeShippingSnapshots", "forecast.server"],
      ["unitForecastOf", "forecast.server"],
      ["kitPackagingForecast", "forecast.server"],
      ["loadSnapshotKeys", "forecast.server"],
    ] as const) {
      expect(caught(`import { ${name} } from "~/modules/order-finance/${mod}";`), `${name} from ${mod}`).toBe(true);
    }
    expect(caught(`import * as f from "~/modules/order-finance/facts.server";`)).toBe(true);
    expect(caught(`const f = await import("~/modules/order-finance/forecast.server");`)).toBe(true);
    expect(caught(`export { loadOrderFinanceFacts as facts } from "~/modules/order-finance/facts.server";`)).toBe(true);
    expect(caught(`import { syncOrderFinanceMany } from "../modules/order-finance/sync.server";`)).toBe(true);
    // Дозволено: сервіси власника WP4 (requireFinance — перший рядок) і чисті модулі (без грошей з бази).
    expect(caught(`import { loadOrderFinancePanel, loadOrderFinanceCard } from "~/modules/order-finance/card.server";`)).toBe(false);
    expect(caught(`import { listOrderFinance } from "~/modules/order-finance/list.server";`)).toBe(false);
    expect(caught(`import { handleOrderFinanceAction, isOrderFinanceIntent } from "~/modules/order-finance/form-actions.server";`)).toBe(false);
    expect(caught(`import { setOrderFinanceFlag, resyncTestOrders } from "~/modules/order-finance/actions.server";`)).toBe(false);
    expect(caught(`import { uncoveredFeeGateways } from "~/modules/order-finance/fee-coverage";`)).toBe(false);
  });

  it("WP4 (CI2): every export of app/modules/order-finance/*.server.ts is either registered internal or an owner service whose first statement is requireFinance", () => {
    const dir = path.join(APP, "modules", "order-finance");
    const internal = new Set<string>(INTERNAL_ONLY_MODULES);
    const registered = new Set(Object.keys(INTERNAL_POSTING_FUNCTIONS));
    const unsafe: string[] = [];
    let services = 0;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".server.ts"))) {
      const mod = `~/modules/order-finance/${file.replace(/\.ts$/, "")}`;
      const sf = ts.createSourceFile(file, fs.readFileSync(path.join(dir, file), "utf8"), ts.ScriptTarget.Latest, true);
      for (const st of sf.statements) {
        const exported = ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        if (!exported) continue;
        const fns: Array<{ name: string; body: ts.ConciseBody | undefined }> = [];
        if (ts.isFunctionDeclaration(st) && st.name) fns.push({ name: st.name.text, body: st.body });
        if (ts.isVariableStatement(st)) {
          for (const d of st.declarationList.declarations) {
            let init = d.initializer;
            while (init && (ts.isParenthesizedExpression(init) || ts.isSatisfiesExpression(init) || ts.isAsExpression(init))) init = init.expression;
            if (ts.isIdentifier(d.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) fns.push({ name: d.name.text, body: init.body });
          }
        }
        for (const f of fns) {
          if (internal.has(mod)) {
            if (!registered.has(f.name)) unsafe.push(`${file}: ${f.name} (internal-only module, not in INTERNAL_POSTING_FUNCTIONS)`);
            continue;
          }
          if (f.name === "isOrderFinanceIntent" || f.name === "newOperationId") continue; // чисті (без бази й грошей)
          const first = f.body && ts.isBlock(f.body) ? f.body.statements[0]?.getText(sf) ?? "" : "";
          if (!/^requireFinance\(ctx, "(view|manage)"\);$/.test(first)) unsafe.push(`${file}: ${f.name} (first statement: ${first.slice(0, 80)})`);
          else services++;
        }
      }
    }
    expect(unsafe).toEqual([]);
    expect(services).toBeGreaterThanOrEqual(10);
    for (const m of ["sync.server", "facts.server", "forecast.server"]) expect(internal.has(`~/modules/order-finance/${m}`)).toBe(true);
  });

  it("S1 (WP5 core request 1 + audit): shipping-cost / carrier-invoice / settings / Shopify-read internals are caught; WP5 owner services are allowed (self-check)", () => {
    const page = path.join(APP, "pages", "_scanner_sample.tsx");
    const caught = (src: string) => violationsIn(page, src, EXPOSED).length > 0;
    for (const [name, mod] of [
      ["recordCarrierEstimate", "shipping-costs/estimates.server"],
      ["postDocumentPeriodEntries", "finance-import/posting.server"],
      ["unpostDocumentPeriodEntries", "finance-import/posting.server"],
      ["activePeriodEntryIds", "finance-import/posting.server"],
      ["orderIdsOfInvoices", "finance-import/posting.server"],
      ["UNALLOCATED_MATCH_STATUSES", "finance-import/posting.server"],
      ["buildImportPlan", "finance-import/plan.server"],
      ["loadCandidates", "finance-import/plan.server"],
      ["baseNumberNorm", "finance-import/plan.server"],
      ["autoResolveForInvoice", "finance-import/import.server"],
      ["loadFinanceSettings", "finance/core/settings.server"],
      ["readOrderFinance", "finance-sync/read.server"],
      ["readAllAgreements", "finance-sync/read.server"],
      ["readOrderRefunds", "finance-sync/read.server"],
      ["MAX_AGREEMENT_PAGES", "finance-sync/read.server"],
      ["ensureFinanceState", "finance/core/store.server"],
      ["updateFinanceState", "finance/core/store.server"],
    ] as const) {
      expect(caught(`import { ${name} } from "~/modules/${mod}";`), `${name} from ${mod}`).toBe(true);
      expect(caught(`import { ${name} as x } from "../modules/${mod}.ts";`), `${name} aliased/relative from ${mod}`).toBe(true);
    }
    for (const mod of ["shipping-costs/estimates.server", "finance-import/posting.server", "finance-import/plan.server", "finance-sync/read.server"]) {
      expect(caught(`import * as m from "~/modules/${mod}";`), `namespace ${mod}`).toBe(true);
      expect(caught(`const m = await import("~/modules/${mod}");`), `dynamic ${mod}`).toBe(true);
      expect(caught(`export * from "~/modules/${mod}";`), `export * ${mod}`).toBe(true);
    }
    expect(caught(`import type { ImportPlan } from "~/modules/finance-import/plan.server";`)).toBe(true);
    expect(caught(`import type { RecordCarrierEstimateInput } from "~/modules/shipping-costs/estimates.server";`)).toBe(true);
    // Змішані модулі: простір імен / динамічний імпорт відкривають внутрішню функцію.
    expect(caught(`import * as imp from "~/modules/finance-import/import.server";`)).toBe(true);
    expect(caught(`const s = await import("~/modules/finance/core/settings.server");`)).toBe(true);
    // Дозволено: сервіси власника WP5 (requireFinance першим рядком) і чисті модулі.
    expect(caught(`import { checkImport, inspectImport, saveImport } from "~/modules/finance-import/import.server";`)).toBe(false);
    expect(caught(`import { actOnInvoiceDiscrepancy, getCarrierInvoice, ignoreInvoiceLine, listCarrierInvoices, matchInvoiceLine, voidCarrierInvoice } from "~/modules/finance-import/invoices.server";`)).toBe(false);
    expect(caught(`import { loadShippingStatistics } from "~/modules/shipping-costs/stats.server";`)).toBe(false);
    expect(caught(`import { buildDemoSample } from "~/modules/finance-import/sample.server";`)).toBe(false);
    expect(caught(`import { saveImportProfile } from "~/modules/finance-import/profiles.server";`)).toBe(false);
    expect(caught(`import { getFinanceSettings, saveFinanceSettings } from "~/modules/finance/core/settings.server";`)).toBe(false);
    expect(caught(`import { validReportedCost } from "~/modules/shipping-costs/estimates";`)).toBe(false);
  });

  it("exposure is transitive through real re-export files (export * / export { x as y } from)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f8-scan-"));
    try {
      const a = path.join(dir, "bridge-a.ts");
      const b = path.join(dir, "bridge-b.ts");
      const c = path.join(dir, "bridge-c.ts");
      fs.writeFileSync(a, `export * from "~/modules/finance/core/discrepancies.server";\n`);
      fs.writeFileSync(b, `export { openDiscrepancy as open, listDiscrepancies } from "./bridge-a";\n`);
      fs.writeFileSync(c, `export { listDiscrepancies } from "./bridge-b";\n`);
      const exposed = exposureMap([...APP_FILES, a, b, c]);
      const sample = path.join(dir, "page.tsx");
      expect(violationsIn(sample, `import { open } from "./bridge-b";`, exposed)).not.toEqual([]);
      expect(violationsIn(sample, `import * as x from "./bridge-a";`, exposed)).not.toEqual([]);
      expect(violationsIn(sample, `import { listDiscrepancies } from "./bridge-b";`, exposed)).toEqual([]);
      // bridge-c реекспортує лише публічну функцію — простір імен дозволено.
      expect(violationsIn(sample, `import * as x from "./bridge-c";`, exposed)).toEqual([]);
      // Реекспорт будь-якого значення суто внутрішнього модуля (не лише з переліку) публічним модулем — обхід F8.
      const d = path.join(dir, "bridge-d.ts");
      fs.writeFileSync(d, `export { poolStatesAt as states } from "~/modules/costing/pool-read.server";\nexport { itemPairsInLockOrder as pairs } from "~/modules/costing/valuation.server";\nexport { DASH } from "~/components/finance/format-ui";\n`);
      const exposed2 = exposureMap([...APP_FILES, d]);
      expect(violationsIn(sample, `import { states } from "./bridge-d";`, exposed2)).not.toEqual([]);
      expect(violationsIn(sample, `import { pairs } from "./bridge-d";`, exposed2)).not.toEqual([]);
      expect(violationsIn(sample, `import * as y from "./bridge-d";`, exposed2)).not.toEqual([]);
      expect(violationsIn(sample, `import { DASH } from "./bridge-d";`, exposed2)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Аудит S1 (F8, §14.1): експорти фінансових модулів, які досягають бази / Shopify (параметр Db / Tx / ServiceContext з
 * `db` / AdminGraphql…), але не перевіряють актора й НЕ є внутрішніми за реєстром, — кожен перевірено вручну: грошей не
 * повертають і фінансових таблиць не пишуть. Новий такий експорт без рішення (сервіс власника / реєстр F8 / рядок тут з
 * причиною) — тест падає.
 */
const AUDITED_NO_MONEY: Record<string, { names: readonly string[]; why: string }> = {
  "app/modules/finance/core/closed-month.server": {
    names: ["closedMonthsAmong", "closedMonthsBetween", "isMonthClosed", "assertMonthOpen", "assertMonthsOpen"],
    why: "period status (open / closed) only",
  },
  "app/modules/finance/core/locks.server": {
    names: ["lockFinanceOrder", "lockFinanceOrders", "lockFinanceOperation", "lockFinanceImport", "lockFinancePartner", "lockFinancePeriodShared", "lockFinancePeriodExclusive", "lockValuation"],
    why: "advisory locks, no data",
  },
  "app/modules/finance/core/profit-label.server": { names: ["loadMonthStatuses", "loadProfitLabel"], why: "month status / profit label code" },
  "app/modules/finance/core/rate-mode.server": { names: ["resolveRateMode"], why: "rate mode code" },
  "app/modules/finance/core/settings.server": { names: ["isValuationCurrencyLocked"], why: "boolean" },
  "app/modules/finance/core/store.server": { names: ["getDefaultStore"], why: "store row (id, name, shop currency code); creates the default row idempotently" },
  "app/modules/finance/periods/periods.server": {
    names: ["loadPeriodRow", "isPackagingAccountedInTotal", "confirmItemEntries", "confirmItemExpenses", "computeChecklistFacts"],
    why: "month status, checklist counts",
  },
  "app/modules/fx/rate-for.server": { names: ["rateFor", "createRateResolver"], why: "exchange rates (reference data), no business amounts" },
  "app/modules/fx/rate-lock.server": { names: ["lockRateDates", "lockClosedMonthRates"], why: "advisory locks" },
  "app/modules/costing/batch-writeoff.server": { names: ["writeOffEligibleBatchIds"], why: "batch ids" },
  "app/modules/costing/manual-costs.server": { names: ["resolveCostTarget", "nextEffectiveFrom", "unvaluedCounts", "soldWithoutCostSplit"], why: "ids, dates, unit counts" },
  "app/modules/finance-sync/backfill-status.server": { names: ["countOrdersWithoutFacts", "countUnreadableOrders"], why: "counts" },
  "app/modules/finance-sync/facts-view.server": { names: ["loadReconciliationState"], why: "check statuses / codes only (expected / actual amounts are dropped)" },
  "app/modules/expenses/expenses.server": { names: ["resolveOrderRef"], why: "order id / number" },
  "app/modules/partners/currency.server": { names: ["shopCurrencyOf", "commissionCurrenciesOf"], why: "currency codes" },
  "app/modules/returns/amounts.server": { names: ["returnsCurrency", "sumGroups"], why: "currency codes; sumGroups converts rows the caller already holds (reads only rates)" },
  "app/modules/returns/cases.server": {
    names: ["resolveReturnOrder", "listReturnCases", "listCarrierReturnHints", "getReturnCase", "returnFormOrder", "createManualReturnCase", "openReturnFromCarrierHint", "updateReturnCase", "returnCasesOfOrder"],
    why: "WP9 staff services without amounts (orders.view / orders.edit, §14.2); amounts — amounts.server (requireFinance)",
  },
  "app/modules/returns/facts.server": {
    names: ["loadShippingFacts", "loadRefundSources", "loadRefundSourcesForOrders", "loadReceiptMovementIds", "loadReceiptSources"],
    why: "return sources: ids, dates, quantities",
  },
  "app/modules/returns/insights.server": { names: ["loadLineOrigins", "loadCaseLines", "caseInsights"], why: "units and flags" },
  "app/modules/returns/stats.server": { names: ["includeTestOrdersSetting", "returnRate", "returnStats"], why: "boolean; case counts and rates (amounts — returnMoneyStats, requireFinance)" },
  "app/modules/finance-import/profiles.server": { names: ["findProfileBySignature"], why: "column-mapping profile, no amounts" },
};

const SERVICE_FIRST = /^requireFinance\((?:ctx|\{ actor \}), "(?:view|manage)"\);$/;
/** Типи, через які функція досягає бази чи мережі (Shopify, перевізники). */
const REACH_TYPE = /\b(?:Db|Tx|DbOrTx|AdminGraphql|\w*Deps|DatabaseHandle|RequestContext)\b/;
const REACH_CONTEXT_KEYS = /"(?:db|shopify|carriers)"/;
/** Ідентифікатори типів параметрів-контекстів, що самі бази не досягають (ServiceContext — лише як Pick без db, typeReaches). */
const SAFE_TYPE_IDENTS = new Set(["Actor", "Pick", "Omit", "Partial", "Readonly", "Record", "ReadonlyArray", "Array", "Date", "AppMode", "ServiceContext", "Promise"]);

/** Чи може параметр (текст типу з розгорнутими локальними псевдонімами) дістатися бази / мережі. */
function typeReaches(typeText: string): boolean {
  if (REACH_TYPE.test(typeText)) return true;
  const stripped = typeText.replace(/Pick<\s*ServiceContext\s*,([^>]*)>/g, (_m, keys: string) => (REACH_CONTEXT_KEYS.test(keys) ? "Db" : "Picked"));
  return REACH_TYPE.test(stripped) || /\bServiceContext\b/.test(stripped);
}

interface ExportedFn {
  name: string;
  first: string;
  reaches: boolean;
  calleeOfFirst: string | null;
}

/** Експортовані функції файла (оголошення й `export const x = (…) =>`) з першим оператором і досяжністю бази. */
function exportedFunctionsOf(file: string): { fns: ExportedFn[]; local: Map<string, string> } {
  const src = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const aliases = new Map<string, string>();
  for (const st of sf.statements) {
    if (ts.isTypeAliasDeclaration(st)) aliases.set(st.name.text, st.type.getText(sf));
    if (ts.isInterfaceDeclaration(st)) aliases.set(st.name.text, st.getText(sf));
  }
  const expand = (text: string, depth = 0): string =>
    depth > 3 ? text : text.replace(/\b[A-Z][A-Za-z0-9_]*\b/g, (id) => (aliases.has(id) ? `(${expand(aliases.get(id)!, depth + 1)})` : id));
  const firstOf = (body: ts.ConciseBody | undefined) => (body && ts.isBlock(body) ? (body.statements[0]?.getText(sf) ?? "") : body ? `return ${body.getText(sf)}` : "");
  const calleeOf = (first: string) => /^(?:(?:const|let)\s+[\w${}\s,[\]]+\s*=\s*)?(?:return\s+)?(?:await\s+)?([A-Za-z_$][\w$]*)\(\s*ctx\b/.exec(first)?.[1] ?? null;
  const fns: ExportedFn[] = [];
  /** Усі функції файла (для делегування: перший оператор сервісу — виклик сервісу того самого файла). */
  const local = new Map<string, string>();
  const visit = (name: string, params: ts.NodeArray<ts.ParameterDeclaration>, body: ts.ConciseBody | undefined, exported: boolean) => {
    const first = firstOf(body);
    local.set(name, first);
    if (!exported) return;
    // Консервативно: параметр із назвою контексту / бази / клієнта досягає бази, якщо його тип не доведено безпечним —
    // кожен ідентифікатор типу або локальний (розгорнуто й перевірено вище), або з переліку безпечних (актор, Pick
    // ServiceContext без db / shopify / carriers — це перевіряє typeReaches, утиліти TS).
    const reaches = params.some((p) => {
      const raw = p.type ? p.type.getText(sf) : "";
      if (typeReaches(expand(raw))) return true;
      if (!/^(?:db|tx|ctx|deps|admin|context|database|handle|client)$/i.test(p.name.getText(sf))) return false;
      const idents = raw.match(/\b[A-Z][A-Za-z0-9_]*\b/g) ?? [];
      return raw === "" || !idents.every((id) => aliases.has(id) || SAFE_TYPE_IDENTS.has(id));
    });
    fns.push({ name, first, reaches, calleeOfFirst: calleeOf(first) });
  };
  for (const st of sf.statements) {
    const exported = ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(st) && st.name) visit(st.name.text, st.parameters, st.body, exported);
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        let init = d.initializer;
        while (init && (ts.isParenthesizedExpression(init) || ts.isSatisfiesExpression(init) || ts.isAsExpression(init))) init = init.expression;
        if (ts.isIdentifier(d.name) && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) visit(d.name.text, init.parameters, init.body, exported);
      }
    }
  }
  return { fns, local };
}

/**
 * Рішення для кожної експортованої функції фінансових модулів: «internal-module» | «registered» | «service» |
 * «delegating-service» | «pure» | «audited» — або порушення (рядок).
 */
function auditFinanceExports(dirs: readonly string[], audited: typeof AUDITED_NO_MONEY) {
  const registered = INTERNAL_POSTING_FUNCTIONS as Record<string, string>;
  const decisions = new Map<string, string>();
  const violations: string[] = [];
  for (const dir of dirs) {
    for (const file of walk(path.resolve(dir)).filter((f) => /\.tsx?$/.test(f) && !/\.d\.ts$/.test(f))) {
      const id = fileModuleId(file);
      const spec = `~/${id.replace(/^app\//, "")}`;
      const { fns, local } = exportedFunctionsOf(file);
      for (const f of fns) {
        const key = `${id}#${f.name}`;
        let decision: string;
        if (INTERNAL_ONLY.has(id)) decision = "internal-module";
        else if (registered[f.name] === spec) decision = "registered";
        else if (SERVICE_FIRST.test(f.first)) decision = "service";
        else if (f.calleeOfFirst && SERVICE_FIRST.test(local.get(f.calleeOfFirst) ?? "")) decision = "delegating-service";
        else if (!f.reaches) decision = "pure";
        else if (audited[id]?.names.includes(f.name)) decision = "audited";
        else {
          violations.push(`${key}: reaches the database / network without requireFinance and is neither registered in INTERNAL_POSTING_FUNCTIONS nor audited (first statement: ${f.first.slice(0, 70)})`);
          continue;
        }
        decisions.set(key, decision);
      }
    }
  }
  return { decisions, violations };
}

describe("audit S1: every export of a stage-6 finance module is an owner service, registered internal, pure or audited no-money (F8, §14.1)", () => {
  it("no unclassified export that reaches the database / Shopify", () => {
    const { decisions, violations } = auditFinanceExports(FINANCE_MODULE_DIRS, AUDITED_NO_MONEY);
    expect(violations).toEqual([]);
    // Аудит не порожній і не застарілий: кожна назва переліку справді існує й досі потребує рішення «audited».
    for (const [mod, { names }] of Object.entries(AUDITED_NO_MONEY)) {
      for (const n of names) expect(decisions.get(`${mod}#${n}`), `${mod}#${n}`).toBe("audited");
    }
    const count = (d: string) => [...decisions.values()].filter((v) => v === d).length;
    expect(count("service")).toBeGreaterThanOrEqual(90);
    expect(count("registered") + count("internal-module")).toBeGreaterThanOrEqual(100);
    // Сервіси WP5 (requireFinance першим рядком або делегування сервісу того самого файла) і реєстр WP5.
    for (const k of [
      "app/modules/finance-import/import.server#inspectImport",
      "app/modules/finance-import/import.server#checkImport",
      "app/modules/finance-import/import.server#saveImport",
      "app/modules/finance-import/invoices.server#listCarrierInvoices",
      "app/modules/finance-import/invoices.server#getCarrierInvoice",
      "app/modules/finance-import/invoices.server#matchInvoiceLine",
      "app/modules/finance-import/invoices.server#voidCarrierInvoice",
      "app/modules/finance-import/profiles.server#saveImportProfile",
      "app/modules/finance-import/sample.server#loadDemoSampleLines",
      "app/modules/shipping-costs/stats.server#loadShippingStatistics",
    ]) {
      expect(decisions.get(k), k).toBe("service");
    }
    expect(decisions.get("app/modules/finance-import/sample.server#buildDemoSample")).toBe("delegating-service");
    expect(decisions.get("app/modules/finance-import/import.server#autoResolveForInvoice")).toBe("registered");
    expect(decisions.get("app/modules/finance/core/settings.server#loadFinanceSettings")).toBe("registered");
    for (const k of ["app/modules/shipping-costs/estimates.server#recordCarrierEstimate", "app/modules/finance-import/posting.server#postDocumentPeriodEntries", "app/modules/finance-import/plan.server#buildImportPlan", "app/modules/finance-sync/read.server#readOrderFinance"]) {
      expect(decisions.get(k), k).toBe("internal-module");
    }
  });

  it("self-check: an unregistered money reader / writer without requireFinance is reported; registering or a requireFinance first line clears it", () => {
    // Поза app/ (інші тести обходять app/ паралельно); ідентичність модуля — шлях від кореня проєкту.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f8-audit-"));
    try {
      const file = path.join(dir, "probe.server.ts");
      fs.writeFileSync(
        file,
        [
          `import type { DbOrTx } from "~/db/client.server";`,
          `import type { ServiceContext } from "~/server/types";`,
          `type Ctx = Pick<ServiceContext, "db" | "actor">;`,
          `export async function leakTotals(db: DbOrTx) { return db; }`,
          `export async function leakViaCtx(ctx: Ctx) { return ctx.db; }`,
          `export async function ownerTotals(ctx: Ctx) {\n  requireFinance(ctx, "view");\n  return ctx.db;\n}`,
          `export async function ownerExport(ctx: Ctx) {\n  const t = await ownerTotals(ctx);\n  return t;\n}`,
          `export function pureSum(a: string, ctx: Pick<ServiceContext, "now" | "mode">) { return a + ctx.mode; }`,
          `export const leakArrow = async (tx: DbOrTx) => tx;`,
          `export async function leakDeps(deps: ImportedJobDeps) { return deps; }`,
          `export async function leakUnknownCtx(ctx: ImportedCtx) { return ctx; }`,
          `export async function leakUntyped(db) { return db; }`,
          `export function actorOnly(ctx: { actor: Actor }) { return ctx.actor.id; }`,
          `interface PlainCtx { state: string; recognizedOn: string | null }`,
          `export function planLike(lines: readonly string[], ctx: PlainCtx & { shopCurrency: string }) { return lines.length + ctx.state; }`,
        ].join("\n"),
      );
      const r = auditFinanceExports([dir], {});
      const id = fileModuleId(file);
      const leaks = [`${id}#leakArrow`, `${id}#leakDeps`, `${id}#leakTotals`, `${id}#leakUnknownCtx`, `${id}#leakUntyped`, `${id}#leakViaCtx`];
      expect(r.violations.map((v) => v.split(":")[0]).sort()).toEqual(leaks);
      expect(r.decisions.get(`${id}#ownerTotals`)).toBe("service");
      expect(r.decisions.get(`${id}#ownerExport`)).toBe("delegating-service");
      for (const pure of ["pureSum", "actorOnly", "planLike"]) expect(r.decisions.get(`${id}#${pure}`), pure).toBe("pure");
      // Рішення через перелік аудиту знімає порушення лише для названих функцій.
      const r2 = auditFinanceExports([dir], { [id]: { names: ["leakTotals"], why: "probe" } });
      expect(r2.violations.map((v) => v.split(":")[0]).sort()).toEqual(leaks.filter((l) => !l.endsWith("#leakTotals")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Фінансові модулі етапу 6 (усі пакети). */
const FINANCE_MODULE_DIRS = [
  "app/modules/finance",
  "app/modules/fx",
  "app/modules/costing",
  "app/modules/order-finance",
  "app/modules/finance-sync",
  "app/modules/finance-reports",
  "app/modules/finance-analytics",
  "app/modules/finance-import",
  "app/modules/shipping-costs",
  "app/modules/expenses",
  "app/modules/partners",
  "app/modules/returns",
  "app/integrations/fx",
];

describe("scanner: finance modules never use normalizeAmount (F4, §14.3 п. 5)", () => {
  it("no finance module imports normalizeAmount", () => {
    const offenders: string[] = [];
    for (const dir of FINANCE_MODULE_DIRS) {
      for (const file of walk(path.resolve(dir))) {
        const src = fs.readFileSync(file, "utf8");
        for (const imp of importsOf(src)) if (imp.names.includes("normalizeAmount")) offenders.push(rel(file));
        if (/\bnormalizeAmount\s*\(/.test(src)) offenders.push(`${rel(file)} (call)`);
      }
    }
    expect(offenders).toEqual([]);
    expect(walk(path.resolve("app/modules/finance")).length).toBeGreaterThan(10);
  });
});

describe("pointers to guard tests are real", () => {
  it("every tests/stage6/** file named in app/ source or comments exists", () => {
    const missing: string[] = [];
    for (const file of walk(APP)) {
      for (const m of fs.readFileSync(file, "utf8").matchAll(/tests\/stage6\/[\w./-]+?\.test\.ts/g)) {
        if (!fs.existsSync(path.join(ROOT, m[0]))) missing.push(`${rel(file)} → ${m[0]}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
