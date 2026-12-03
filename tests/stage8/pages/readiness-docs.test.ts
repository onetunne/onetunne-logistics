/**
 * Етап 8 (S8-3B): документи власника не відстають від коду.
 * - docs/telegram-readiness.md — рядок для кожної команди меню (TELEGRAM_BOT_COMMANDS), кнопки постійної клавіатури
 *   (MENU_SECTIONS), зареєстрованої дії бота (listActions — нова дія пакета → новий рядок) і типу сповіщення
 *   (NOTIFICATION_TYPES); у кожному рядку — стан ✅ / 🧪 / 🔌;
 * - docs/telegram-bot-setup.md — посилається лише на факти, що є в дослідженні (T… / R…), має ключові кроки й не містить
 *   нічого схожого на справжній токен;
 * - npm-скрипт test:e2e:stage8 запускає scripts/e2e-stage8.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeT } from "~/i18n";
import { NOTIFICATION_TYPES } from "~/modules/messenger/constants";
import { listActions } from "~/modules/messenger/registry";
import { registerBuiltinScreens } from "~/modules/messenger/screens/index.server";
import { MENU_SECTIONS } from "~/modules/messenger/screens/menu.server";
import { TELEGRAM_BOT_COMMANDS } from "~/modules/telegram/setup.server";

const read = (file: string) => fs.readFileSync(path.resolve(file), "utf8");
const rowOf = (doc: string, first: string) => doc.split("\n").find((l) => l.startsWith(`| ${first} |`));
const STATUS = /\| (✅|🧪|🔌) \|/;

describe("docs/telegram-readiness.md", () => {
  const doc = read("docs/telegram-readiness.md");

  it("a row with a status for every bot command", () => {
    for (const command of TELEGRAM_BOT_COMMANDS) expect(rowOf(doc, `\`/${command}\``), command).toMatch(STATUS);
  });

  it("a row with a status for every persistent-keyboard section (Ukrainian label)", () => {
    const t = makeT("uk");
    for (const s of MENU_SECTIONS) expect(rowOf(doc, t(s.labelKey)), s.labelKey).toMatch(STATUS);
  });

  it("a row with a status for every registered bot action (a new action needs a new row)", () => {
    registerBuiltinScreens();
    const names = listActions().map((a) => a.name);
    expect(names).toContain("link.logout");
    for (const name of names) expect(rowOf(doc, `\`${name}\``), name).toMatch(STATUS);
  });

  it("a row with a status for every notification type", () => {
    for (const type of NOTIFICATION_TYPES) expect(rowOf(doc, `\`${type}\``), type).toMatch(STATUS);
  });

  it("states honestly what is prepared only and what is not verified", () => {
    expect(doc).toMatch(/\| Голосові команди \|[^\n]*\| 🔌 \|/);
    expect(doc).toMatch(/\| Довільні запити до зовнішньої ШІ-моделі \|[^\n]*\| 🔌 \|/);
    expect(doc).toMatch(/Симулятор чату[^\n]*\| 🧪 \|/);
    expect(doc).toMatch(/Нічого з етапу 8 не перевірено на справжньому Telegram/);
  });
});

describe("docs/telegram-bot-setup.md (owner guide)", () => {
  const guide = read("docs/telegram-bot-setup.md");
  const facts = read("docs/stage8-handoffs/research/telegram-render-facts.md");

  it("cites only facts that exist in the research file", () => {
    const cited = new Set<string>();
    for (const m of guide.matchAll(/\b([TR])(\d{1,3})(?:[–-]\1?(\d{1,3}))?\b/g)) {
      const from = Number(m[2]);
      const to = m[3] ? Number(m[3]) : from;
      for (let n = from; n <= to; n++) cited.add(`${m[1]}${n}`);
    }
    expect(cited.size).toBeGreaterThan(10);
    for (const id of cited) expect(facts, id).toContain(`**${id}.`);
  });

  it("has the key steps: BotFather, Render (Save and deploy), connect, link, staff, personal data, sleep, token leak", () => {
    for (const s of [
      "/newbot",
      "/setjoingroups",
      "/token",
      "TELEGRAM_BOT_TOKEN",
      "Environment",
      "Add variable",
      "Save and deploy",
      "Save only",
      "«Підключити бота»",
      "«Прив'язати мій Telegram»",
      "«Підключити ще раз»",
      "«Вимкнути»",
      "Лише на явний запит",
      "засинає",
      "НЕ підключено",
    ]) {
      expect(guide, s).toContain(s);
    }
    expect(guide).toMatch(/\*\*Ніколи\*\* не надсилайте токен/);
  });

  it("contains nothing that looks like a real bot token", () => {
    for (const file of ["docs/telegram-bot-setup.md", "docs/stage8-testing.md", "docs/telegram-readiness.md"]) {
      expect(read(file), file).not.toMatch(/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/);
    }
  });
});

describe("owner test guide and npm script", () => {
  it("test:e2e:stage8 runs scripts/e2e-stage8.mjs; the guide points to it", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["test:e2e:stage8"]).toBe("node scripts/e2e-stage8.mjs");
    expect(fs.existsSync(path.resolve("scripts/e2e-stage8.mjs"))).toBe(true);
    const testing = read("docs/stage8-testing.md");
    expect(testing).toContain("npm run test:e2e:stage8");
    expect(testing).toMatch(/НЕ перевірено/);
  });
});
