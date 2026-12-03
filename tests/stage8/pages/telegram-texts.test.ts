/**
 * Етап 8, фінальний огляд — тексти сторінок «Telegram» і симулятора (app/i18n/messages/telegram-page.ts):
 * - E14: множина «останні 181 повідомлення» (не «останнє»);
 * - E19: «Бот вимкнено власником» — «(не частіше разу на годину)» скрізь, де сторінка описує цю відповідь;
 * - E11: в англійських рядках — лише “ ”, без « »;
 * - E12: назви кнопок і карток у посиланнях — справжні підписи («Підключити бота» / «Підключити ще раз», «Правила бота»,
 *   «Бот увімкнено», «Доступ увімкнено», «Працівники», «Відв'язати», «Мій Telegram», «Зберегти»), без «політики бота»;
 * - E2, E23, A1, A3: точні формулювання, які цитують документи власника.
 */
import { describe, expect, it } from "vitest";
import { DICTIONARIES, makeT } from "~/i18n";
import pageMessages from "~/i18n/messages/telegram-page";

const uk = makeT("uk");
const en = makeT("en");
const UK = pageMessages.uk;
const EN = pageMessages.en;

/** Усі «…» (uk) / “…” (en) у тексті — без вкладених лапок. */
function quotes(text: string, locale: "uk" | "en"): string[] {
  const re = locale === "uk" ? /«([^«»]+)»/g : /“([^“”]+)”/g;
  return [...text.matchAll(re)].map((m) => m[1]!);
}

describe("E14: plural of «останні … повідомлення»", () => {
  it("one-form numbers (1, 21, 181) read «останні», never «останнє»", () => {
    expect(uk("telegramPage.sim.truncated", { count: 181 })).toBe("Показано останні 181 повідомлення. «Очистити чат» прибирає старі.");
    expect(uk("telegramPage.sim.truncated", { count: 21 })).toBe("Показано останні 21 повідомлення. «Очистити чат» прибирає старі.");
    expect(uk("telegramPage.sim.truncated", { count: 1 })).toBe("Показано останні 1 повідомлення. «Очистити чат» прибирає старі.");
    expect(uk("telegramPage.sim.truncated", { count: 3 })).toBe("Показано останні 3 повідомлення. «Очистити чат» прибирає старі.");
    expect(uk("telegramPage.sim.truncated", { count: 200 })).toBe("Показано останні 200 повідомлень. «Очистити чат» прибирає старі.");
    expect(UK["telegramPage.sim.truncated"]).not.toContain("останнє");
    expect(en("telegramPage.sim.truncated", { count: 181 })).toBe("Showing the last 181 messages. “Clear chat” removes old ones.");
  });
});

describe("E19: «Бот вимкнено власником» — at most once an hour", () => {
  it("every page text that quotes the disabled-bot reply says how often it comes", () => {
    const reply = { uk: `«${uk("bot.core.disabledByOwner").replace(/\.$/, "")}»`, en: `“${en("bot.core.disabledByOwner").replace(/\.$/, "")}”` };
    const ukKeys = Object.keys(UK).filter((k) => UK[k]!.includes(reply.uk));
    expect(ukKeys.sort()).toEqual(["telegramPage.bot.disconnectPauseHint", "telegramPage.policy.enabledHelp", "telegramPage.sim.botDisabled"]);
    for (const key of ukKeys) expect(UK[key], key).toContain(`${reply.uk} (не частіше разу на годину)`);
    const enKeys = Object.keys(EN).filter((k) => EN[k]!.includes(reply.en));
    expect(enKeys.sort()).toEqual(ukKeys.sort());
    for (const key of enKeys) expect(EN[key], key).toContain(`${reply.en} (at most once an hour)`);
  });
});

describe("E11 / E12: quotes and names", () => {
  it("English strings use “ ” only — no « »", () => {
    const bad = Object.entries(EN).filter(([, v]) => /[«»]/.test(v)).map(([k]) => k);
    expect(bad).toEqual([]);
  });

  it("Ukrainian references to the connect button and the rules card use the real labels; no «політика бота»", () => {
    const connectLabels = new Set([UK["telegramPage.bot.connect"], UK["telegramPage.bot.reconnect"]]);
    expect([...connectLabels]).toEqual(["Підключити бота", "Підключити ще раз"]);
    for (const [key, text] of Object.entries(UK)) {
      for (const q of quotes(text, "uk")) if (q.startsWith("Підключити")) expect(connectLabels.has(q), `${key}: «${q}»`).toBe(true);
      expect(text, key).not.toMatch(/політик/i);
    }
    expect(UK["telegramPage.policy.title"]).toBe("Правила бота");
    for (const [key, text] of Object.entries(EN)) {
      for (const q of quotes(text, "en")) if (q.startsWith("Connect")) expect(["Connect the bot", "Connect again"], `${key}: “${q}”`).toContain(q);
      expect(text, key).not.toMatch(/bot policy/i);
    }
  });

  it("labels quoted by the new texts exist exactly as the app shows them (uk and en)", () => {
    const labels = (t: typeof uk) => ({
      rules: t("telegramPage.policy.title"),
      enabled: t("telegramPage.policy.enabled"),
      save: t("common.save"),
      access: t("staff.active"),
      staff: t("nav.staff"),
      unlink: t("telegramPage.my.unlink"),
      myTelegram: t("telegramPage.my.title"),
    });
    const u = labels(uk);
    const e = labels(en);
    expect(u).toEqual({ rules: "Правила бота", enabled: "Бот увімкнено", save: "Зберегти", access: "Доступ увімкнено", staff: "Працівники", unlink: "Відв'язати", myTelegram: "Мій Telegram" });
    const expectQuotes = (key: string, names: Array<keyof typeof u>) => {
      for (const n of names) {
        expect(quotes(UK[key]!, "uk"), `${key} uk ${n}`).toContain(u[n]);
        expect(quotes(EN[key]!, "en"), `${key} en ${n}`).toContain(e[n]);
      }
    };
    expectQuotes("telegramPage.bot.disconnectPauseHint", ["rules", "enabled"]);
    expectQuotes("telegramPage.policy.reinstallHint", ["enabled", "save"]);
    expectQuotes("telegramPage.links.offboardingWarning", ["access", "staff"]);
    expectQuotes("telegramPage.links.ownDisableRefused", ["unlink", "myTelegram"]);
  });

  it("the production-batches notification keeps the page's name; the bot's English name matches it (E11)", () => {
    expect(UK["telegramPage.notifyType.production_ready"]).toBe("Готовність виробничих партій");
    expect(EN["telegramPage.notifyType.production_ready"]).toBe("Production batches ready");
    expect(en("bot.notify.type.production_ready")).toBe(EN["telegramPage.notifyType.production_ready"]);
  });
});

describe("exact wordings quoted by the owner documents", () => {
  it("E2: «Відключити» says what really stops, and that «Бот увімкнено» stops everything without disconnecting", () => {
    expect(UK["telegramPage.bot.disconnectConfirm"]).toBe(
      "Telegram перестане передавати застосунку повідомлення — бот не відповідатиме й не надсилатиме сповіщень, доки ви знову не підключите. Прив'язки збережуться.",
    );
    expect(UK["telegramPage.bot.disconnectPauseHint"]).toMatch(/^Зупинити все можна й без відключення: «Правила бота» → зніміть «Бот увімкнено»\./);
    expect(EN["telegramPage.bot.disconnectConfirm"]).toBe(
      "Telegram will stop passing messages to the app — the bot will not answer or send notifications until you connect it again. Links are kept.",
    );
  });

  it("A1: the demo-password explanation (uk / en) and the unknown-address note name the variables", () => {
    expect(UK["telegramPage.bot.demoPasswordRequired"]).toBe(
      "Щоб керувати справжнім ботом із демо, задайте DEMO_PASSWORD — інакше будь-хто з доступом до демо зможе перепідключити бота.",
    );
    expect(EN["telegramPage.bot.demoPasswordRequired"]).toBe(
      "To manage the real bot from the demo, set DEMO_PASSWORD — otherwise anyone with access to the demo could reconnect the bot.",
    );
    expect(UK["telegramPage.bot.publicUrlUnknownDemo"]).toContain("RENDER_EXTERNAL_URL");
    expect(EN["telegramPage.bot.publicUrlUnknownDemo"]).toContain("RENDER_EXTERNAL_URL");
  });

  it("A3: the offboarding warning and the reinstall hint", () => {
    expect(UK["telegramPage.links.offboardingWarning"]).toBe(
      "Видалення працівника в Shopify не вимикає його Telegram: вимкніть прив'язку тут або зніміть «Доступ увімкнено» в розділі «Працівники».",
    );
    expect(UK["telegramPage.policy.reinstallHint"]).toContain("Після повторного встановлення ввімкніть його тут");
  });

  it("E21: quiet hours are parameterised by QUIET_HOURS and say that nothing is delayed", () => {
    expect(UK["telegramPage.notify.quietHours"]).toBe("Тихі години: з {from} до {to} за Києвом усі сповіщення приходять без звуку. Вони не затримуються — лише без сигналу.");
    expect(EN["telegramPage.notify.quietHours"]).toContain("They are not delayed");
  });

  it("E23: no unverified «works exactly like the bot in Telegram» claim", () => {
    for (const [key, text] of Object.entries(UK)) expect(text, key).not.toMatch(/так само, як (бот )?у Telegram/);
    for (const [key, text] of Object.entries(EN)) expect(text, key).not.toMatch(/exactly like|just like in Telegram/);
    expect(UK["telegramPage.demo.body"]).toContain("через той самий конвеєр бота");
    expect(UK["telegramPage.demo.body"]).toContain("на справжньому Telegram ще не перевірено");
    expect(UK["telegramPage.sim.how1"]).toContain("На справжньому Telegram бота ще не перевірено");
  });

  it("every new key exists in both languages (and in the merged dictionaries)", () => {
    for (const key of [
      "telegramPage.bot.publicUrlUnknownDemo",
      "telegramPage.bot.demoPasswordTitle",
      "telegramPage.bot.demoPasswordRequired",
      "telegramPage.bot.demoPasswordSimulator",
      "telegramPage.bot.disconnectPauseHint",
      "telegramPage.notify.quietHours",
      "telegramPage.policy.reinstallHint",
      "telegramPage.links.offboardingWarning",
      "telegramPage.links.ownDisableRefused",
    ]) {
      expect(DICTIONARIES.uk[key], key).toBeTruthy();
      expect(DICTIONARIES.en[key], key).toBeTruthy();
    }
  });
});
