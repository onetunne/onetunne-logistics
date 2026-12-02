/**
 * Етап 6, S5 (R6-22): експорт XLSX НЕ кладе сервер із `NODE_OPTIONS=--max-old-space-size=192` (рекомендація README для
 * Render). Книга write-excel-file будується в пам'яті, тож обсяг обмежено FINANCE_EXPORT_XLSX_MAX_ROWS рядків на книгу;
 * CSV лишається FINANCE_EXPORT_MAX_ROWS (лише рядок тексту).
 *
 * Перевірка — в ОКРЕМОМУ процесі Node (fixtures/export-memory-child.ts) з тим самим лімітом купи: нестача пам'яті V8 —
 * аварійне завершення процесу, яке в процесі тестів не перехопити. «Баласт» 64 МБ ≈ купа самого застосунку (≈ 48 МБ,
 * виміряно на збірці сервера) + запас на рядки БД і паралельну роботу. Розкладка — 33 стовпці набору `entries`.
 * До виправлення (ліміт XLSX = 50 000) процес падав: `FATAL ERROR: … JavaScript heap out of memory`.
 *
 * Виміряно на справжньому шляху (PostgreSQL, 50 000 записів журналу, Node 22, `--max-old-space-size=192`):
 * `entries` XLSX 50 000 → OOM; 20 000 → потрібно > 128 МБ; 10 000 → ≤ 96 МБ; `entries` CSV 50 000 → ≤ 128 МБ.
 * Дані вигадані.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FINANCE_EXPORT_MAX_ROWS, FINANCE_EXPORT_XLSX_MAX_ROWS } from "~/modules/finance-reports/export-contract";

const CHILD = path.resolve(__dirname, "fixtures/export-memory-child.ts");
/** Купа застосунку (≈ 48 МБ) + запас — утримується в дочірньому процесі весь час побудови файлу. */
const APP_BALLAST_MB = 64;

function build(format: "xlsx" | "csv", rows: number, heapMb: number): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [`--max-old-space-size=${heapMb}`, "--import", "tsx", CHILD, format, String(rows), String(APP_BALLAST_MB)], {
    cwd: path.resolve(__dirname, "../../.."),
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  return { status: r.status, out: r.stdout ?? "", err: (r.stderr ?? "").slice(0, 400) };
}

const parse = (out: string) => JSON.parse(out.trim().split("\n").pop() ?? "{}") as { ok?: boolean; rows?: number; columns?: number };

describe("R6-22: export memory under --max-old-space-size=192", () => {
  it(`XLSX at the workbook limit (${FINANCE_EXPORT_XLSX_MAX_ROWS} rows × 33 columns) builds under a 192 MB heap with the app's heap held`, () => {
    const r = build("xlsx", FINANCE_EXPORT_XLSX_MAX_ROWS, 192);
    expect(r.err).not.toMatch(/heap out of memory/);
    expect(r.status, r.err).toBe(0);
    expect(parse(r.out)).toMatchObject({ ok: true, rows: FINANCE_EXPORT_XLSX_MAX_ROWS, columns: 33 });
  }, 150_000);

  it("XLSX at the limit leaves ≥ 64 MB of the 192 MB heap free (still builds under 128 MB)", () => {
    const r = build("xlsx", FINANCE_EXPORT_XLSX_MAX_ROWS, 128);
    expect(r.status, r.err).toBe(0);
    expect(parse(r.out).ok).toBe(true);
  }, 150_000);

  it(`CSV at its limit (${FINANCE_EXPORT_MAX_ROWS} rows) builds under a 192 MB heap with the app's heap held`, () => {
    const r = build("csv", FINANCE_EXPORT_MAX_ROWS, 192);
    expect(r.status, r.err).toBe(0);
    expect(parse(r.out)).toMatchObject({ ok: true, rows: FINANCE_EXPORT_MAX_ROWS });
  }, 150_000);
});
