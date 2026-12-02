/**
 * Етап 6, WP12b (крок S3): матриця простежуваності §20.8 (docs/stage6-design.md) — кожен золотий випадок G1–G19
 * (з підвипадками, перелік — GOLDEN_CASE_IDS еталонної моделі) і кожен інваріант I1–I19 має рядок; у стовпці «застосунок»
 * — щонайменше один тест, що веде справжній застосунок; кожен названий файл існує й згадує свій id (окремим словом: G1 не
 * зараховується за G1b); стан — complete / partial. Таблиця §20.3 (PostgreSQL): кожен файл існує й запускається лише з
 * TEST_DATABASE_URL (або містить такі блоки). Кожен тест tests/stage6/golden|invariants|pg названо в матриці.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GOLDEN_CASE_IDS } from "../reference/golden";

const ROOT = path.resolve(".");
const DOC = fs.readFileSync(path.join(ROOT, "docs/stage6-design.md"), "utf8");
const T = (p: string) => path.join(ROOT, "tests/stage6", p);
const INVARIANT_IDS = Array.from({ length: 19 }, (_, i) => `I${i + 1}`);

function section(): string {
  const start = DOC.indexOf("### 20.8.");
  expect(start, "§20.8 exists").toBeGreaterThan(0);
  const end = DOC.indexOf("\n## 21.", start);
  return DOC.slice(start, end > 0 ? end : undefined);
}

function tableRows(text: string, header: RegExp): string[][] {
  const lines = text.split("\n");
  const h = lines.findIndex((l) => header.test(l));
  expect(h, `table ${header}`).toBeGreaterThanOrEqual(0);
  const rows: string[][] = [];
  for (const l of lines.slice(h + 2)) {
    if (!l.startsWith("|")) break;
    rows.push(l.split("|").slice(1, -1).map((c) => c.trim()));
  }
  return rows;
}

const filesOf = (cell: string) =>
  cell === "—"
    ? []
    : cell
        .split(";")
        .map((x) => x.replace(/\(чисто\)/g, "").trim())
        .filter(Boolean);
const mentions = (file: string, id: string) => new RegExp(`(?<![A-Za-z0-9_])${id}(?![A-Za-z0-9_])`).test(fs.readFileSync(T(file), "utf8"));

describe("§20.8 traceability matrix (G1–G19, I1–I19)", () => {
  const rows = tableRows(section(), /^\| id \| застосунок \| інше \| стан \|/);
  const byId = new Map(rows.map((r) => [r[0]!, r]));

  it("every golden case (with sub-cases) and every invariant has exactly one row", () => {
    const ids = rows.map((r) => r[0]);
    expect(new Set(ids).size, "no duplicate rows").toBe(ids.length);
    expect([...ids].sort()).toEqual([...GOLDEN_CASE_IDS, ...INVARIANT_IDS].sort());
  });

  it("each row names ≥ 1 app-driving test; every named file exists and mentions the id; status is complete / partial", () => {
    const problems: string[] = [];
    for (const [id, row] of byId) {
      const [, app, other, status] = row;
      if (!["complete", "partial"].includes(status!)) problems.push(`${id}: status ${status}`);
      const appFiles = filesOf(app!);
      if (appFiles.length === 0) problems.push(`${id}: no app-driving test`);
      for (const f of appFiles) {
        if (!fs.existsSync(T(f))) problems.push(`${id}: missing ${f}`);
        else if (!mentions(f, id)) problems.push(`${id}: ${f} does not mention ${id}`);
      }
      for (const f of filesOf(other!)) if (!fs.existsSync(T(f))) problems.push(`${id}: missing ${f}`);
    }
    expect(problems).toEqual([]);
  });

  it("§20.3 PostgreSQL table: every file exists and runs on PostgreSQL only with TEST_DATABASE_URL", () => {
    const pg = tableRows(section(), /^\| пункт §20\.3 \| тести \|/);
    expect(pg.length).toBeGreaterThanOrEqual(10);
    const problems: string[] = [];
    for (const [item, cell] of pg) {
      const files = filesOf(cell!);
      if (files.length === 0) problems.push(`${item}: no test`);
      for (const f of files) {
        if (!fs.existsSync(T(f))) problems.push(`${item}: missing ${f}`);
        else if (!/TEST_DATABASE_URL/.test(fs.readFileSync(T(f), "utf8"))) problems.push(`${item}: ${f} has no PostgreSQL-only block`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("every test of tests/stage6/golden, invariants and pg is named in the matrix", () => {
    const text = section();
    const orphans: string[] = [];
    for (const dir of ["golden", "invariants", "pg"]) {
      for (const f of fs.readdirSync(T(dir)).filter((x) => x.endsWith(".test.ts") && x !== "coverage-matrix.test.ts")) {
        if (!text.includes(`${dir}/${f}`)) orphans.push(`${dir}/${f}`);
      }
    }
    expect(orphans).toEqual([]);
  });
});
