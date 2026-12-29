/**
 * «Що відхилить перевізник» (components/carrier-problem.ts): кожна відмова перевірки запиту Nova Post має зрозумілий текст
 * українською й англійською. Відмови збирає сама перевірка (buildCreateShipmentBody) з навмисно зіпсованих запитів, тож
 * новий або змінений текст у mapping.ts без перекладу видно тут. Усі дані вигадані.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { createStaticHandler, createStaticRouter, Outlet, StaticRouterProvider } from "react-router";
import { describe, expect, it } from "vitest";
import { carrierProblemText } from "~/components/carrier-problem";
import { WaybillPreflightPanel } from "~/components/waybill-preflight";
import { makeT } from "~/i18n";
import { buildCreateShipmentBody, type NovaPostShipmentSettings } from "~/integrations/carriers/nova-post/mapping";
import { CarrierError, type CreateShipmentRequest } from "~/integrations/carriers/types";
import type { WaybillPreflight } from "~/modules/shipments/preflight.server";

const SETTINGS = { payerType: "Sender", payerContractNumber: "", deliveryType: "" } as unknown as NovaPostShipmentSettings;

type Party = CreateShipmentRequest["recipient"];
type Address = Party["address"];

const GOOD = {
  sender: { countryCode: "UA", city: "Kyiv", postalCode: "01001", province: null, address1: "вул. Тестова, 5", address2: null, street: "вул. Тестова", building: "5" } satisfies Address,
  recipient: { countryCode: "GB", city: "London", postalCode: "SW1A 1AA", province: null, address1: "12 High Street", address2: null, street: "High Street", building: "12" } satisfies Address,
};

interface Overrides {
  recipient?: Partial<Party>;
  to?: Partial<Address>;
  sender?: Partial<Party>;
  from?: Partial<Address>;
  item?: Partial<CreateShipmentRequest["customsItems"][number]>;
  parcel?: Partial<CreateShipmentRequest["parcels"][number]>;
  declared?: string;
}

/** Відмови перевірки запиту — такі, як їх отримує сторінка замовлення (до 300 знаків). */
function refusals(o: Overrides = {}): string[] {
  const person = { company: null, phone: "+447400123456", branchCode: null };
  const request: CreateShipmentRequest = {
    reference: "OT-1001-1",
    orderNumber: "#1001",
    sender: { ...person, name: "Test Manager", company: "Test Shop LLC", phone: "+380501234567", email: "shop@example.test", address: { ...GOOD.sender, ...o.from }, ...o.sender },
    recipient: { ...person, name: "Test Recipient", email: "buyer@example.test", address: { ...GOOD.recipient, ...o.to }, ...o.recipient },
    parcels: [{ packageCode: "box_m", lengthCm: 30, widthCm: 20, heightCm: 10, actualWeightGrams: 500, volumetricWeightGrams: null, chargeableWeightGrams: 500, ...o.parcel }],
    declaredValue: { amount: o.declared ?? "50.00", currency: "EUR" },
    serviceCode: null,
    customs: {
      invoiceType: "commercial",
      invoiceNumber: "1001",
      invoiceDate: "2026-12-28",
      exportReason: "sale",
      incoterm: "DAP",
      totalValue: { amount: "50.00", currency: "EUR" },
    },
    customsItems: [
      { description: "Cotton T-shirt", descriptionLocal: null, quantity: 1, unitValue: { amount: "50.00", currency: "EUR" }, weightGrams: 300, hsCode: "6109100010", countryOfOrigin: "UA", sku: "TEST-1", material: "cotton", merchantProductId: "TEST-1", manufacturerProductId: "TEST-1", ...o.item },
    ],
  } as CreateShipmentRequest;
  try {
    buildCreateShipmentBody(request, SETTINGS);
    return [];
  } catch (e) {
    if (e instanceof CarrierError) return e.details.map((d) => d.message.slice(0, 300));
    throw e;
  }
}

const uk = makeT("uk");
const en = makeT("en");
/** Одна відмова й два її тексти. */
const texts = (o: Overrides): [string, string][] => refusals(o).map((m) => [carrierProblemText(m, uk), carrierProblemText(m, en)]);

describe("what the carrier will reject — in plain words", () => {
  it("a correct request has no refusals", () => expect(refusals()).toEqual([]));

  it("the customer's address and contacts", () => {
    expect(texts({ to: { street: null, building: null, address1: "3 Oak House, 12 High Street" } })).toEqual([
      [
        "Номер будинку: його не видно окремо від вулиці. Запишіть адресу як «High Street 12» або «12 High Street», а квартиру — у другий рядок.",
        "House number: it is not clearly separate from the street. Write the address as “12 High Street” or “High Street 12” and put the flat in line 2.",
      ],
    ]);
    expect(texts({ recipient: { email: null } })).toEqual([
      [
        "Email: без нього Nova Post не приймає міжнародну накладну. Попросіть email у клієнта та додайте його до замовлення.",
        "Email: Nova Post does not accept an international waybill without it. Ask the customer for an email address and add it to the order.",
      ],
    ]);
    expect(texts({ to: { address2: "12" } })).toEqual([
      [
        "Адреса (рядок 2): повторює номер будинку. Якщо це квартира, напишіть «Flat 5», якщо ні — очистьте рядок.",
        "Address line 2: repeats the house number. If it is the flat, write “Flat 5”; if not, clear the line.",
      ],
    ]);
    expect(texts({ to: { unit: "Flat 3", address2: "x".repeat(95) } })).toEqual([
      [
        "Адреса (рядок 2): разом із квартирою з першого рядка задовго (103, можна до 100 знаків). Скоротіть другий рядок.",
        "Address line 2: too long together with the flat from line 1 (103, the limit is 100 characters). Shorten line 2.",
      ],
    ]);
    const states = { countryCode: "US", postalCode: "10001", city: "New York" };
    expect(texts({ to: { ...states, province: null } }).map(([a]) => a)).toEqual([
      // Відправник адресою (без відділення) — вимога та сама, але виправляти в налаштуваннях.
      "Дані відправника → Регіон / штат: для США, Канади та Ірландії обов'язково. Додайте до адреси (для США — код штату, напр. NY).",
      "Регіон / штат: для США, Канади та Ірландії обов'язково. Додайте до адреси (для США — код штату, напр. NY).",
    ]);
    expect(texts({ to: { ...states, province: "New York" }, from: { province: "Kyiv" } }).map(([a]) => a)).toEqual(["Регіон / штат: потрібен код штату з двох літер, напр. NY."]);
    expect(texts({ to: { postalCode: null, city: "" }, recipient: { phone: "", name: " " } }).map(([a]) => a)).toEqual([
      "Ім'я й прізвище: не заповнено.",
      "Телефон: не заповнено.",
      "Місто: не заповнено.",
      "Поштовий індекс: не заповнено.",
    ]);
    expect(texts({ to: { street: "x".repeat(101), postalCode: "12345678901" } }).map(([a]) => a)).toEqual([
      "Вулиця: задовгий текст (101, можна до 100 знаків). Скоротіть його.",
      "Поштовий індекс: задовгий текст (11, можна до 10 знаків). Скоротіть його.",
    ]);
    const forbidden = "є знаки, яких Nova Post не приймає (< або >, перенесення рядка чи код на кшталт &amp;). Напишіть текст заново без них.";
    for (const address2 of ["Flat <3>", "Flat 3\nring twice", "Smith &amp; Co"]) expect(texts({ to: { address2 } }).map(([a]) => a), address2).toEqual([`Адреса (рядок 2): ${forbidden}`]);
  });

  it("the registered address: one long explanation, not the same refusal twice", () => {
    const germany = { countryCode: "DE", city: "Berlin", postalCode: "10115", address1: "Hauptstr. 12 3", street: null, building: null };
    expect(texts({ to: { ...germany, address1: "Hauptstr. 12", street: "Hauptstr.", building: "12" } })).toEqual([
      [
        "Адреса реєстрації покупця: Nova Post вимагає її для Німеччини, Словаччини, Угорщини й Франції. Дозволити передавати адресу доставки може власник: «Налаштування → Готовність до запуску».",
        "Customer's registered address: Nova Post requires it for Germany, Slovakia, Hungary and France. The owner can allow sending the delivery address: “Settings → Launch readiness”.",
      ],
    ]);
    const lines = texts({ to: germany, recipient: { registrationAddress: { ...GOOD.recipient, ...germany } } }).map(([a]) => a);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^Номер будинку: /);
    expect(lines[1]).toBe("Адреса реєстрації покупця: така сама, як адреса доставки, — виправиться разом із нею.");
  });

  it("settings, products and the parcel: where to correct", () => {
    expect(texts({ from: { street: null, building: null }, sender: { email: null } }).map(([a]) => a)).toEqual([
      "Дані відправника → Email: не заповнено.",
      "Дані відправника → Номер будинку: його не видно окремо від вулиці. Запишіть адресу як «High Street 12» або «12 High Street», а квартиру — у другий рядок.",
    ]);
    expect(texts({ sender: { branchCode: "Відділення №5" } })).toEqual([
      [
        "Дані відправника → Відділення: виберіть його з довідника Nova Post («Налаштування → Дані відправника»).",
        "Sender details → Branch: choose it from the Nova Post directory (“Settings → Sender details”).",
      ],
    ]);
    expect(texts({ item: { hsCode: "610910" } })).toEqual([
      ["Товар 1 → HS-код: потрібно від 8 до 10 цифр. Виправте в «Інше → Товари».", "Product 1 → HS code: 8 to 10 digits are needed. Correct it in “More → Products”."],
    ]);
    const canada = { countryCode: "CA", postalCode: "M5V 2T6", city: "Toronto", province: "ON" };
    expect(texts({ to: canada, from: { province: "Kyiv" }, item: { hsCode: "61091000" } })).toEqual([
      [
        "Товар 1 → HS-код: для Канади й Молдови потрібно рівно 10 цифр. Виправте в «Інше → Товари».",
        "Product 1 → HS code: exactly 10 digits are needed for Canada and Moldova. Correct it in “More → Products”.",
      ],
    ]);
    const sweden = { countryCode: "SE", city: "Stockholm", postalCode: "111 22" };
    expect(texts({ to: sweden, item: { manufacturerProductId: null } } as Overrides)).toEqual([
      [
        "Товар 1 → Номер виробника: його вимагає митниця ЄС. Власник може підтвердити, що товари виробляєте ви самі: «Налаштування → Готовність до запуску».",
        "Product 1 → Manufacturer's item number: EU customs require it. The owner can confirm that you make these products yourselves: “Settings → Launch readiness”.",
      ],
    ]);
    expect(texts({ item: { hsCode: "", description: "", material: "x".repeat(300) } }).map(([a]) => a)).toEqual([
      "Товар 1 → HS-код: не заповнено.",
      "Товар 1 → Митний опис: не заповнено.",
      "Товар 1 → Митний опис: не заповнено.",
      "Товар 1 → Матеріал: задовгий текст (300, можна до 50 знаків). Скоротіть його.",
      "Товар 1 → Матеріал: задовгий текст (300, можна до 255 знаків). Скоротіть його.",
    ]);
    expect(texts({ parcel: { lengthCm: null, widthCm: null, heightCm: null }, declared: "0.00" }).map(([a]) => a)).toEqual([
      "Оголошена вартість: має бути більшою за 0.",
      "Довжина посилки: не заповнено.",
      "Ширина посилки: не заповнено.",
      "Висота посилки: не заповнено.",
    ]);
    expect(texts({ parcel: { actualWeightGrams: 0 } }).map(([a]) => a)[0]).toBe("Вага посилки: не заповнено.");
    expect(texts({ item: { countryOfOrigin: "Ukraine" } })).toEqual([["Товар 1 → Країна походження: неправильний формат.", "Product 1 → Country of origin: wrong format."]]);
  });

  it("an unknown refusal stays exactly as the carrier wrote it", () => {
    for (const message of [
      "recipient.phone must be in E.164 format (+<country><number>)",
      "payerContractNumber: required for payer type ThirdPerson",
      "recipient.somethingNew: required",
      "Nova Post request could not be built: TypeError",
      "",
    ]) {
      expect(carrierProblemText(message, uk)).toBe(message);
    }
  });
});

describe("the pre-check panel on the order page", () => {
  async function render(locale: "uk" | "en", messages: string[]): Promise<string> {
    const preflight: WaybillPreflight = {
      carrier: { code: "nova_post", displayName: "Nova Post", mode: "live", canCreate: false, canValidate: true, canQuote: false },
      checks: [{ key: "carrierRules", ok: false, params: { count: messages.length } }],
      carrierProblems: messages.map((message) => ({ field: null, message })),
      notices: [],
      summary: null,
      ready: false,
    };
    const shell = { mode: "app", basePath: "/app", actor: null, nav: [], automation: { mode: "semi", globalPause: false }, openProblems: 0, demo: null };
    const page = { id: "x", path: "x", Component: () => h(WaybillPreflightPanel, { preflight, canOpenSettings: true }) };
    const layout = { id: "routes/app-layout", path: "app", loader: () => shell, Component: Outlet, children: [page] };
    const handler = createStaticHandler([{ id: "root", path: "/", loader: () => ({ locale }), Component: Outlet, children: [layout] }] as never);
    const context = await handler.query(new Request("http://localhost/app/x"));
    if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
    return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
  }

  it("shows the refusals in the language of the interface, without technical field paths", async () => {
    const messages = refusals({ to: { street: null, building: null }, recipient: { email: null } });
    expect(messages).toHaveLength(2);
    const ukrainian = await render("uk", messages);
    expect(ukrainian).toContain("Порушень правил перевізника: 2");
    expect(ukrainian).toContain("Номер будинку: його не видно окремо від вулиці.");
    expect(ukrainian).toContain("Email: без нього Nova Post не приймає міжнародну накладну.");
    const english = await render("en", messages);
    expect(english).toContain("House number: it is not clearly separate from the street.");
    for (const html of [ukrainian, english]) expect(html).not.toMatch(/addressParts|recipient\./);
  });
});
