/**
 * Резервна копія (пакет B): чисті частини — назва файлу за Києвом (зима / літо, північ), слово підтвердження,
 * порядок таблиць за зовнішніми ключами, відношення міграцій, правила «порожньої бази» (кожне правило — відоме
 * значення), тексти uk/en для кожної причини, групи й підсвічування (динамічні ключі `backup.*.${…}`).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MESSAGE_MODULES, makeT } from "~/i18n";
import { orderByForeignKeys } from "~/modules/backup/catalog.server";
import {
  BACKUP_DATA_GROUPS,
  BACKUP_EXCLUDED_TABLES,
  BACKUP_PROBLEMS,
  RESTORE_REFUSALS,
  backupFileName,
  backupHeaderSchema,
  isRestoreConfirmation,
} from "~/modules/backup/format";
import { BACKUP_HIGHLIGHT_TABLES, migrationRelation } from "~/modules/backup/reader.server";
import { RESTORE_RULES } from "~/modules/backup/restore-rules";

describe("file name (Kyiv time)", () => {
  it("winter UTC+2, summer UTC+3, midnight rolls the date", () => {
    expect(backupFileName(new Date("2026-01-15T22:30:00Z"))).toBe("onetunne-backup-20260116-0030.jsonl.gz");
    expect(backupFileName(new Date("2026-07-01T21:05:00Z"))).toBe("onetunne-backup-20260702-0005.jsonl.gz");
    expect(backupFileName(new Date("2026-12-15T14:22:59Z"))).toBe("onetunne-backup-20261215-1622.jsonl.gz");
    expect(backupFileName(new Date("2026-03-29T00:59:00Z"))).toBe("onetunne-backup-20260329-0259.jsonl.gz");
    expect(backupFileName(new Date("2026-03-29T01:00:00Z"))).toBe("onetunne-backup-20260329-0400.jsonl.gz");
  });
});

describe("restore confirmation word", () => {
  it("accepts ВІДНОВИТИ / RESTORE (any case, spaces around, Latin I for І)", () => {
    for (const ok of ["ВІДНОВИТИ", " відновити ", "Відновити", "ВIДНОВИТИ", "RESTORE", "restore", "\tRestore\n"]) expect(isRestoreConfirmation(ok), ok).toBe(true);
  });
  it("refuses anything else", () => {
    for (const bad of ["", "ВІДНОВИ", "ВІДНОВИТИ!", "ВІД НОВИТИ", "так", "yes", "RESTOR", null, undefined]) expect(isRestoreConfirmation(bad), String(bad)).toBe(false);
  });
});

describe("foreign-key order", () => {
  it("parents first, ties by name, self references ignored, cycles reported", () => {
    const parents = new Map<string, string[]>([
      ["c", ["b", "c"]],
      ["b", ["a"]],
      ["d", ["a"]],
    ]);
    expect(orderByForeignKeys(["d", "c", "b", "a"], parents)).toEqual({ order: ["a", "b", "c", "d"], cyclic: [] });
    const cycle = new Map<string, string[]>([
      ["x", ["y"]],
      ["y", ["x"]],
    ]);
    expect(orderByForeignKeys(["x", "y", "z"], cycle)).toEqual({ order: ["z"], cyclic: ["x", "y"] });
  });
});

describe("migration relation", () => {
  const m = (idx: number, tag = `00${idx}_x`, hash = "h") => ({ idx, tag, hash });
  it("same only with the same idx, tag and hash", () => {
    expect(migrationRelation(m(17), m(17))).toBe("same");
    expect(migrationRelation(m(17, "0017_x", "other"), m(17))).toBe("different");
    expect(migrationRelation(m(16), m(17))).toBe("older");
    expect(migrationRelation(m(18), m(17))).toBe("newer");
    expect(migrationRelation(m(17), null)).toBe("different");
  });
});

describe("header schema", () => {
  const header = {
    format: "ot-backup",
    version: 1,
    createdAt: "2026-12-15T14:22:00.000Z",
    appCommit: null,
    migration: { idx: 17, tag: "0017_stabilization", hash: "a".repeat(64) },
    tables: [{ name: "orders", columns: ["id"] }],
    sequences: [],
  };
  it("accepts a valid header and rejects unknown keys / bad identifiers", () => {
    expect(backupHeaderSchema.safeParse(header).success).toBe(true);
    expect(backupHeaderSchema.safeParse({ ...header, extra: 1 }).success).toBe(false);
    expect(backupHeaderSchema.safeParse({ ...header, tables: [{ name: "orders; drop table x", columns: ["id"] }] }).success).toBe(false);
    expect(backupHeaderSchema.safeParse({ ...header, tables: [{ name: "orders", columns: ['id"'] }] }).success).toBe(false);
  });
});

describe("restore rules", () => {
  it("every rule is well-formed; excluded tables have no rule", () => {
    for (const [table, rule] of Object.entries(RESTORE_RULES)) {
      expect(BACKUP_EXCLUDED_TABLES, table).not.toContain(table);
      if (rule.kind === "app") continue;
      expect(BACKUP_DATA_GROUPS, table).toContain(rule.group);
      // Умови — фрагменти SQL з каталогу коду (не з даних): без крапки з комою й коментарів.
      for (const p of [rule.kind === "data" ? rule.except : rule.human, rule.kind === "replace" ? rule.silent : undefined]) {
        if (p !== undefined) expect(p, table).not.toMatch(/;|--|\/\*/);
      }
    }
  });
  it("work of people blocks: waybills, warehouse, production, finance documents (any row)", () => {
    for (const t of ["shipments", "inventory_movements", "stock_items", "production_batches", "finance_expenses", "finance_periods", "partners", "carrier_invoices"]) {
      expect(RESTORE_RULES[t], t).toMatchObject({ kind: "data" });
      expect((RESTORE_RULES[t] as { except?: string }).except, t).toBeUndefined();
    }
  });
});

describe("texts uk / en", () => {
  const keys = (locale: "uk" | "en") => new Set(Object.keys(MESSAGE_MODULES.backup?.[locale] ?? {}));
  it("the backup module is registered and has the same keys in both languages", () => {
    expect(keys("uk").size).toBeGreaterThan(50);
    expect([...keys("uk")].sort()).toEqual([...keys("en")].sort());
  });
  it("every problem, refusal, group, highlight and compatibility state has a text", () => {
    const dynamic = [
      ...BACKUP_PROBLEMS.map((p) => `backup.problem.${p}`),
      ...RESTORE_REFUSALS.map((r) => `backup.refusal.${r}`),
      ...BACKUP_DATA_GROUPS.map((g) => `backup.group.${g}`),
      ...BACKUP_HIGHLIGHT_TABLES.map((h) => `backup.highlight.${h}`),
      ...["same", "older", "newer", "different", "schema"].map((c) => `backup.compat.${c}`),
    ];
    for (const locale of ["uk", "en"] as const) for (const k of dynamic) expect(keys(locale).has(k), `${locale} ${k}`).toBe(true);
  });
  it("every key of the module is used (literal key or a dynamic family), and every literal key exists", () => {
    const files = [
      "app/components/database-backup.tsx",
      "app/pages/settings-backup.tsx",
      ...fs.readdirSync("app/modules/backup").map((f) => path.join("app/modules/backup", f)),
    ];
    const source = files.map((f) => fs.readFileSync(f, "utf8")).join("\n");
    const literal = new Set([...source.matchAll(/"(backup\.[a-zA-Z]+\.[a-zA-Z_.]+|backup\.[a-zA-Z]+)"/g)].map((m) => m[1]!));
    const families = [...source.matchAll(/`(backup\.[a-zA-Z.]+\.)\$\{/g)].map((m) => m[1]!);
    expect(families.sort()).toEqual(["backup.compat.", "backup.compat.", "backup.group.", "backup.highlight.", "backup.problem.", "backup.refusal."].sort());
    const unused = [...keys("uk")].filter((k) => !literal.has(k) && !families.some((f) => k.startsWith(f)));
    expect(unused).toEqual([]);
    // Ключі в коді, схожі на ключі текстів (не дії журналу backup.downloaded / backup.restored і не журнал логера).
    const logActions = /^backup\.(downloaded|restored|[a-z_]+_(failed|error|interrupted))$/;
    const missing = [...literal].filter((k) => !logActions.test(k) && k !== "backup.jsonl.gz" && !keys("uk").has(k));
    expect(missing).toEqual([]);
  });
  it("uk plural of days and placeholders render", () => {
    const uk = makeT("uk");
    expect(uk("backup.lastDays", { days: 1 })).toBe("1 день тому");
    expect(uk("backup.lastDays", { days: 3 })).toBe("3 дні тому");
    expect(uk("backup.lastDays", { days: 8 })).toBe("8 днів тому");
    expect(makeT("en")("backup.lastDays", { days: 1 })).toMatch(/^1 day ago$/);
    expect(uk("backup.restore.word", { word: "ВІДНОВИТИ" })).toContain("ВІДНОВИТИ");
  });
});

describe("the backup file goes only to the owner's browser", () => {
  it("only the backup route builds the file (no bot, Sidekick, AI, job or integration imports the exporter / reader / restore)", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(e.name)) files.push(full);
      }
    };
    walk("app");
    const importers = (module: string) =>
      files.filter((f) => !f.startsWith(path.join("app", "modules", "backup")) && new RegExp(`from "~/modules/backup/${module}"`).test(fs.readFileSync(f, "utf8")));
    expect(importers("export.server")).toEqual(["app/pages/settings-backup.tsx"]);
    expect(importers("upload.server")).toEqual(["app/pages/settings-backup.tsx"]);
    // Сторінка блоку — лише типи (import type) серверних модулів.
    for (const m of ["reader.server", "restore.server"]) {
      for (const f of importers(m)) {
        expect(["app/pages/settings-backup.tsx", "app/components/database-backup.tsx"], `${f} imports ${m}`).toContain(f);
        if (f.endsWith("database-backup.tsx")) expect(fs.readFileSync(f, "utf8")).toMatch(new RegExp(`import type [^;]+ from "~/modules/backup/${m}"`));
      }
    }
  });
});
