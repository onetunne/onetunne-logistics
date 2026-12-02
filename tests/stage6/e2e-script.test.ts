import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Етап 6, крок S4 (§20.6): E2E-перевірка етапу 6 запускається npm-скриптом (як `test:e2e:stage5`,
 * tests/stage5/readiness-docs-scripts.test.ts), файл існує й розбирається Node (без запуску браузера).
 */
const SCRIPT = path.resolve("scripts/e2e-stage6.mjs");

describe("scripts/e2e-stage6.mjs", () => {
  it("test:e2e:stage6 runs scripts/e2e-stage6.mjs, which exists and parses (node --check)", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["test:e2e:stage6"]).toBe("node scripts/e2e-stage6.mjs");
    expect(fs.existsSync(SCRIPT)).toBe(true);
    const r = spawnSync(process.execPath, ["--check", SCRIPT], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("uses the stage-5 E2E variables and writes e2e-stage6-report.json", () => {
    const src = fs.readFileSync(SCRIPT, "utf8");
    for (const v of ["BASE_URL", "SCREENSHOTS_DIR", "E2E_SKIP_PHONES", "E2E_SKIP_EN", "E2E_TIMEOUT"]) expect(src, v).toContain(`process.env.${v}`);
    expect(src).toContain("e2e-stage6-report.json");
    // Лише демо: скрипт не відкриває робочих маршрутів /app/*.
    expect(src).not.toMatch(/["'`]\/app\//);
  });
});
