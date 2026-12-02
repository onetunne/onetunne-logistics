/**
 * Етап 6, WP10: документи підготовки не відстають від коду (docs/stage6-design.md §13.3–§13.4):
 * - docs/finance-readiness.md — рядок таблиці для кожної команди `FINANCE_COMMAND_NAMES`, кожного набору експорту
 *   `FINANCE_EXPORT_DATASETS` і кожного поля `FinanceAnalystDatasetV1`, у кожному рядку — тест;
 * - docs/telegram-warehouse-readiness.md §5 — правило фінансових звітів (лише власник, особистий чат, лише читання);
 * - docs/ai-whatsapp-readiness.md — фінансові інструменти читання (кожна назва `FINANCE_TOOLS`).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FINANCE_TOOLS } from "~/modules/assistant/tools.server";
import { FINANCE_ANALYST_FIELDS } from "~/modules/finance-reports/analyst.server";
import { FINANCE_COMMAND_NAMES } from "~/modules/finance-reports/commands.server";
import { DATASET_FORMATS, FINANCE_EXPORT_DATASETS } from "~/modules/finance-reports/export-contract";

const read = (file: string) => fs.readFileSync(path.resolve(file), "utf8");
const rowOf = (doc: string, name: string) => doc.split("\n").find((l) => l.startsWith(`| \`${name}\` |`));
const section = (doc: string, from: string, to: string) => doc.slice(doc.indexOf(from), doc.indexOf(to));

describe("docs/finance-readiness.md", () => {
  const doc = read("docs/finance-readiness.md");

  it("lists every finance command with permission, risk and a test", () => {
    const commands = section(doc, "## 4.", "## 5.");
    for (const name of FINANCE_COMMAND_NAMES) {
      const row = rowOf(commands, name);
      expect(row, name).toBeTruthy();
      expect(row).toMatch(/\| finance\.view \| читання \| `?[\w/.-]*commands-ai\.test\.ts`? \|$/);
      expect(fs.existsSync(path.resolve("tests/stage6/reports/commands-ai.test.ts"))).toBe(true);
    }
    expect(commands).toMatch(/не більше 366 днів/);
    expect(commands).toMatch(/`command\|<operationId>`/);
  });

  it("lists every export dataset with its formats and a test", () => {
    const exp = section(doc, "## 3.", "## 4.");
    for (const dataset of FINANCE_EXPORT_DATASETS) {
      const row = rowOf(exp, dataset);
      expect(row, dataset).toBeTruthy();
      expect(row, dataset).toContain(`| ${DATASET_FORMATS[dataset].join(", ")} |`);
      expect(row, dataset).toMatch(/export-datasets\.test\.ts/);
    }
    expect(exp).toMatch(/50 000 рядків/);
    expect(exp).toMatch(/без формул/);
  });

  it("lists every field of FinanceAnalystDatasetV1 and the forbidden key pattern", () => {
    const ai = section(doc, "## 6.", "## 7.");
    for (const field of FINANCE_ANALYST_FIELDS) expect(rowOf(ai, field), field).toMatch(/commands-ai\.test\.ts/);
    expect(ai).toContain("`name|email|phone|address|city|zip|postal|note`");
  });

  it("states honestly what is not implemented (bot, model, sending)", () => {
    const not = doc.slice(doc.indexOf("## 9."));
    expect(not).toMatch(/Telegram-бот/);
    expect(not).toMatch(/мовної моделі|мовна модель|Підключення мовної моделі/);
    expect(doc).toMatch(/лише\s+підготовка/);
  });
});

describe("telegram §5 and AI readiness", () => {
  it("§5: finance reports — owner only, private chat only, read only; warehouse commands still return no costs", () => {
    const tg = read("docs/telegram-warehouse-readiness.md");
    const conf = section(tg, "## 5. Конфіденційність", "## 6.");
    expect(conf).toMatch(/Фінансові звіти й команди фінансів \(етап 6\) — лише власнику/);
    expect(conf).toMatch(/\*\*лише в особистому чаті\*\*/);
    expect(conf).toMatch(/\*\*лише читання\*\*/);
    expect(conf).toMatch(/в командах складу\*\* не повертаються/);
    expect(tg).toMatch(/\| Перевищення витрат `cost_overrun` \|/);
  });

  it("docs/ai-whatsapp-readiness.md names every finance tool as read-only, owner only", () => {
    const ai = read("docs/ai-whatsapp-readiness.md");
    for (const tool of FINANCE_TOOLS) expect(ai, tool.name).toContain(`\`${tool.name}\``);
    expect(ai).not.toMatch(/Фінансових інструментів немає/);
    expect(ai).toMatch(/лише читання й лише власнику/);
  });
});
