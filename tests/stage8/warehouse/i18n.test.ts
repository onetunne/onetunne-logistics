/**
 * Етап 8 (S8-2B): повнота динамічних родин текстів бота (склад / фінанси) і межа даних кнопок (64 байти, T49) для
 * найдовших маршрутів пакета. Глобальний тест i18n бачить лише літеральні t("…"); родини `bot.finance.period.${…}` тощо
 * перевіряються тут. Фінальний огляд: англійські тексти — лапки “ ”, без «етап 6», назва типу сповіщення як на сторінці
 * (E11); тексти пошуку залишків (C3 / E1). Чисті перевірки — без бази.
 */
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "~/i18n";
import notifyMessages from "~/i18n/messages/bot-notify";
import warehouseMessages from "~/i18n/messages/bot-warehouse";
import { FINANCE_EXPORT_DATASET_NAMES } from "~/domain/finance";
import { encodeRoute, MAX_CALLBACK_BYTES, utf8Bytes } from "~/modules/messenger/callbacks";
import { BOT_FINANCE_PERIODS } from "~/modules/messenger/finance/periods";
import { EXPORT_PERIODS } from "~/modules/messenger/finance/export.server";
import { RECEIPT_REASONS } from "~/modules/warehouse/constants";

const has = (key: string) => key in DICTIONARIES.uk && key in DICTIONARIES.en;

describe("bot warehouse / finance texts", () => {
  it("dynamic key families are complete in uk and en", () => {
    const keys = [
      ...BOT_FINANCE_PERIODS.map((p) => `bot.finance.period.${p}`),
      ...["toProduce", "inProduction", "notProduced"].map((k) => `bot.stock.bat.remaining.${k}`),
      ...["opened", "not_opened", "untracked"].map((k) => `bot.stock.item.tracking.${k}`),
      ...FINANCE_EXPORT_DATASET_NAMES.map((d) => `financeReports.export.dataset.${d}`),
      ...RECEIPT_REASONS.map((r) => `warehouse.reason.${r}`),
    ];
    expect(keys.filter((k) => !has(k))).toEqual([]);
  });

  it("English texts of the bot's warehouse / finance and notification modules: “ ” quotes (no « »), no stage jargon, type names as on the page (review E11)", () => {
    for (const mod of [warehouseMessages, notifyMessages]) {
      for (const [key, text] of Object.entries(mod.en)) expect(text, key).not.toMatch(/[«»]/);
    }
    for (const locale of ["uk", "en"] as const) {
      for (const [key, text] of Object.entries({ ...warehouseMessages[locale], ...notifyMessages[locale] })) expect(text, key).not.toMatch(/Stage \d|етапу \d/);
    }
    expect(DICTIONARIES.en["bot.finance.exp.limits"]).toMatch(/^Export limits: /);
    expect(DICTIONARIES.uk["bot.finance.exp.limits"]).toMatch(/^Межі експорту: /);
    expect(DICTIONARIES.en["bot.notify.type.production_ready"]).toBe("Production batches ready");
    expect(DICTIONARIES.en["bot.notify.type.production_ready"]).toBe(DICTIONARIES.en["telegramPage.notifyType.production_ready"]);
  });

  it("stock search: the button-flow «nothing found» says how to cancel; the text-command variant names the search button (review C3 / E1)", () => {
    expect(DICTIONARIES.uk["bot.stock.search.none"]).toContain("або /cancel, щоб скасувати пошук");
    expect(DICTIONARIES.en["bot.stock.search.none"]).toContain("or /cancel to stop searching");
    for (const locale of ["uk", "en"] as const) {
      expect(DICTIONARIES[locale]["bot.stock.search.noneText"]).toContain("{button}");
      expect(DICTIONARIES[locale]["bot.stock.search.noneText"]).not.toContain("/cancel");
    }
  });

  it("the longest button data of the package fits 64 bytes", () => {
    const uuid = "00000000-0000-4000-8000-000000000000";
    const longest = [
      encodeRoute("s", "rcv", "bl", uuid, 99),
      encodeRoute("s", "res", uuid, 9999),
      encodeRoute("s", "nb", "v", uuid),
      encodeRoute("s", "rcv", "rs", "customer_return"),
      encodeRoute("f", "rep", uuid),
      ...FINANCE_EXPORT_DATASET_NAMES.flatMap((d) => EXPORT_PERIODS.map((p) => encodeRoute("f", "exp", d, "xlsx", p))),
    ];
    for (const data of longest) expect(utf8Bytes(data), data).toBeLessThanOrEqual(MAX_CALLBACK_BYTES);
  });
});
