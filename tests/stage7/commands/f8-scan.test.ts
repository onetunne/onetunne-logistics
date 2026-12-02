/**
 * Етап 7 (S7-1): F8 (docs/stage6-design.md §14.1, docs/stage7-design.md §11) — командний шар і база знань не імпортують
 * внутрішніх функцій проведення фінансів (INTERNAL_POSTING_FUNCTIONS) і суто внутрішніх модулів (INTERNAL_ONLY_MODULES,
 * INTERNAL_JOB_MODULES): ні іменовано, ні простором імен, ні динамічно, ні реекспортом. Фінансові інструменти читають
 * лише сервіси власника (runFinanceCommand, loadProductionStats з actor). Сканер розв'язує `~/`, відносні шляхи й `.ts`.
 * (Загальний сканер tests/stage6/core/access-scanner.test.ts має фіксований перелік поверхонь — REQUEST S7-1:
 * додати туди app/modules/commands/**.)
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { INTERNAL_JOB_MODULES, INTERNAL_ONLY_MODULES, INTERNAL_POSTING_FUNCTIONS } from "~/modules/finance/core/contracts";

const ROOT = path.resolve(".");
const APP = path.join(ROOT, "app");
const EXTS = [".ts", ".tsx", ".mjs", ".js"];
const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : /\.(tsx?|mjs)$/.test(e.name) ? [p] : [];
  });
}

/** Специфікатор → ідентичність модуля від кореня без розширення (null — пакет npm). */
export function resolveModule(spec: string, fromFile: string): string | null {
  let abs: string;
  if (spec.startsWith("~/")) abs = path.join(APP, spec.slice(2));
  else if (spec.startsWith("./") || spec.startsWith("../")) abs = path.resolve(path.dirname(fromFile), spec);
  else return null;
  abs = abs.replace(/\.(?:tsx?|mjs|js)$/, "");
  if (!EXTS.some((e) => fs.existsSync(abs + e)) && EXTS.some((e) => fs.existsSync(path.join(abs, `index${e}`)))) abs = path.join(abs, "index");
  return rel(abs);
}

interface Ref {
  kind: "named" | "namespace" | "default" | "dynamic" | "side-effect" | "reexport";
  names: string[];
  from: string;
}

/** Імпорти: статичні (іменовані, простір імен, типовий), побічні, реекспорти, динамічні import(). */
export function importsOf(src: string): Ref[] {
  const code = src.replace(/(^|\n)[ \t]*\/\*[\s\S]*?\*\//g, "$1").replace(/^[ \t]*\/\/.*$/gm, "");
  const out: Ref[] = [];
  for (const m of code.matchAll(/\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g)) {
    const clause = m[1]!.trim();
    if (/\*\s+as\s+/.test(clause)) out.push({ kind: "namespace", names: [], from: m[2]! });
    const braces = /\{([\s\S]*)\}/.exec(clause);
    if (braces) out.push({ kind: "named", names: braces[1]!.split(",").map((x) => x.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim()).filter(Boolean), from: m[2]! });
    if (/^[A-Za-z_$][\w$]*\s*(,|$)/.test(clause) && !clause.startsWith("type ")) out.push({ kind: "default", names: [], from: m[2]! });
  }
  for (const m of code.matchAll(/\bimport\s+["']([^"']+)["']/g)) out.push({ kind: "side-effect", names: [], from: m[1]! });
  for (const m of code.matchAll(/\bexport\s+(?:type\s+)?(?:\*|\{([^}]*)\})\s*(?:as\s+\w+\s*)?from\s+["']([^"']+)["']/g)) {
    out.push({ kind: "reexport", names: (m[1] ?? "*").split(",").map((x) => x.trim().split(/\s+as\s+/)[0]!.trim()).filter(Boolean), from: m[2]! });
  }
  for (const m of code.matchAll(/\bimport\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) out.push({ kind: "dynamic", names: [], from: m[1]! });
  return out;
}

const moduleIdOf = (spec: string) => rel(path.join(APP, spec.replace(/^~\//, "")));
const INTERNAL_NAMES = new Set(Object.keys(INTERNAL_POSTING_FUNCTIONS));
const INTERNAL_ONLY = new Set([...INTERNAL_ONLY_MODULES, ...INTERNAL_JOB_MODULES].map(moduleIdOf));
/** Модулі, що визначають внутрішні функції (імпорт простору імен / динамічний — заборонено). */
const DEFINING = new Set(Object.values(INTERNAL_POSTING_FUNCTIONS).map(moduleIdOf));

export function violations(file: string, src: string): string[] {
  const out: string[] = [];
  for (const r of importsOf(src)) {
    const target = resolveModule(r.from, file);
    if (!target) continue;
    if (INTERNAL_ONLY.has(target)) out.push(`${r.kind} import of internal-only module ${target}`);
    for (const n of r.names) if (INTERNAL_NAMES.has(n)) out.push(`${n} from ${r.from}`);
    if (DEFINING.has(target) && (r.kind === "namespace" || r.kind === "dynamic" || r.kind === "default" || (r.kind === "reexport" && r.names.includes("*")))) {
      out.push(`${r.kind} import of ${target} (defines internal posting functions)`);
    }
  }
  return out;
}

const SURFACES = [
  ...walk(path.join(APP, "modules/commands")),
  ...walk(path.join(APP, "modules/knowledge-base")),
  // Етап 8: бот (ядро месенджера й транспорт Telegram) теж не імпортує внутрішніх функцій проведення.
  ...walk(path.join(APP, "modules/messenger")),
  ...walk(path.join(APP, "modules/telegram")),
];

describe("F8: the command layer imports no internal finance posting functions", () => {
  it("finds the surfaces (dispatcher, journal, queries, projections, knowledge base)", () => {
    const names = SURFACES.map(rel);
    for (const f of ["app/modules/commands/dispatch.server.ts", "app/modules/commands/journal.server.ts", "app/modules/commands/queries/finance.server.ts", "app/modules/knowledge-base/search.ts"]) {
      expect(names).toContain(f);
    }
    expect(INTERNAL_NAMES.size).toBeGreaterThan(10);
  });

  it("no violations", () => {
    const found = SURFACES.flatMap((f) => violations(f, fs.readFileSync(f, "utf8")).map((v) => `${rel(f)}: ${v}`));
    expect(found).toEqual([]);
  });

  it("the scanner catches named, namespace, dynamic and re-export imports (self-check)", () => {
    const [fn, spec] = Object.entries(INTERNAL_POSTING_FUNCTIONS)[0]!;
    const internalOnly = INTERNAL_ONLY_MODULES[0]!;
    const file = path.join(APP, "modules/commands/queries/x.server.ts");
    expect(violations(file, `import { ${fn} } from "${spec}";`)).not.toEqual([]);
    expect(violations(file, `import { ${fn} as safe } from "${spec}";`)).not.toEqual([]);
    expect(violations(file, `import * as m from "${spec}";`)).not.toEqual([]);
    expect(violations(file, `const m = await import("${spec}");`)).not.toEqual([]);
    expect(violations(file, `export * from "${spec}";`)).not.toEqual([]);
    expect(violations(file, `import { anything } from "${internalOnly}";`)).not.toEqual([]);
    expect(violations(file, `import { runFinanceCommand } from "~/modules/finance-reports/commands.server";`)).toEqual([]);
  });
});
