/**
 * Етап 6, S5 (R9-40): перевірки форми «Фінанси → Налаштування» до схеми — код країни таблиці прогнозу доставки має бути
 * країною ISO 3166-1 (той самий список, що в перевірці даних замовлень: libphonenumber + коди без телефонного плану),
 * від'ємна сума — власне повідомлення; помилки — на рядку ФОРМИ (порожні рядки форми в масив не потрапляють).
 * Чисті функції, дані вигадані.
 */
import { describe, expect, it } from "vitest";
import { isIsoCountryCode } from "~/modules/finance-reports/countries.server";
import { settingsFieldErrors, settingsFormErrors } from "~/modules/finance-reports/settings-form";
import { DEFAULT_SETTINGS } from "~/modules/settings/schema";

const base = DEFAULT_SETTINGS.finance;

describe("isIsoCountryCode", () => {
  it("accepts ISO 3166-1 alpha-2 countries (also without a phone plan) and rejects non-countries", () => {
    for (const c of ["DE", "PL", "UA", "US", "GB", "XK", "AQ", "BV", "UM", "PN"]) expect(isIsoCountryCode(c), c).toBe(true);
    for (const c of ["XX", "ZZ", "EU", "UN", "UK", "QO", "de", "D", "DEU", ""]) expect(isIsoCountryCode(c), c).toBe(false);
  });
});

describe("settingsFormErrors", () => {
  const parsed = (rows: Array<{ country: string; amount: string }>, formIndex: number[], variance: Partial<typeof base.shippingVariance> = {}) => ({
    value: {
      ...base,
      shippingVariance: { ...base.shippingVariance, ...variance },
      shippingForecast: { ...base.shippingForecast, byCountry: rows.map((r) => ({ ...r, currency: "EUR" })) },
    },
    byCountryFormIndex: formIndex,
  });

  it("«XX» → countryUnknown, «-5» → amountNegative, on the FORM row; valid rows and the schema's own cases are left to the schema", () => {
    const errors = settingsFormErrors(parsed([{ country: "DE", amount: "10" }, { country: "XX", amount: "10" }, { country: "PL", amount: "-5" }, { country: "Germany", amount: "abc" }], [0, 2, 3, 5]), isIsoCountryCode);
    expect(errors).toEqual({
      "byCountry.2.country": "financeReports.settings.error.countryUnknown",
      "byCountry.3.amount": "financeReports.settings.error.amountNegative",
    });
  });

  it("negative variance amounts → amountNegative; zero and positive → no error", () => {
    expect(settingsFormErrors(parsed([], [], { minAmount: "-1.00", lossMinAmount: "0" }), isIsoCountryCode)).toEqual({ "shippingVariance.minAmount": "financeReports.settings.error.amountNegative" });
    expect(settingsFormErrors(parsed([{ country: "DE", amount: "0" }], [0], { minAmount: "50", lossMinAmount: "100" }), isIsoCountryCode)).toEqual({});
  });

  it("schema errors are mapped to the form row through the parse index", () => {
    expect(settingsFieldErrors({ "shippingForecast.byCountry.1.country": "country", "shippingForecast.byCountry": "duplicateCountry", "partners.holdDays": "x" }, [0, 4])).toEqual({
      "byCountry.4.country": "financeReports.settings.error.country",
      "shippingForecast.byCountry": "financeReports.settings.error.duplicateCountry",
      "partners.holdDays": "financeReports.settings.error.invalid",
    });
  });
});
