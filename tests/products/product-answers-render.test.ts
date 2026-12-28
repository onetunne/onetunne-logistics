/**
 * «Одна відповідь на товар» — серверний рендер блоку (uk / en): усі поля, підказки, причини питання й результати мають тексти
 * (без сирих ключів і незаповнених {параметрів}); HS-код ніколи не вибрано наперед; форма надсилає те, що читає сервер.
 * Дані вигадані.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { ProductAnswers } from "~/components/product-answers";
import { DICTIONARIES, makeT, type Locale } from "~/i18n";
import { decodeExpected, PRODUCT_ANSWER_FIELDS, WHEELIE_BAR_GROUP, type ProductAnswerGroup, type ProductAnswerResult } from "~/modules/products/product-answers";
import { WHEELIE_BAR_ASK_REASONS } from "~/modules/products/wheelie-bar";

const LOCALES = ["uk", "en"] as const;
const HOODIE = "00000000-0000-4000-8000-000000000001";

const BARS: ProductAnswerGroup = {
  key: WHEELIE_BAR_GROUP,
  kind: "wheelie_bar",
  titles: ["ONE TUNNE WHEELIE BAR A", "ONE TUNNE WHEELIE BAR B"],
  productIds: ["00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b"],
  variants: 35,
  missing: { hsCode: 35, customsDescription: 33, weightGrams: 21 },
  hints: {
    hsCode: [
      { value: "8714100000", n: 83, own: true },
      { value: "87141000", n: 2, own: true },
    ],
    customsDescription: [{ value: "Metal wheelie bar", n: 41, own: true }],
  },
  knownWeights: [1800, 2150],
  withoutWeight: ["ONE TUNNE WHEELIE BAR A — Model 1", "ONE TUNNE WHEELIE BAR B"],
  withoutWeightMore: 9,
  materialAsk: null,
};
const HOODIE_GROUP: ProductAnswerGroup = {
  key: HOODIE,
  kind: "product",
  titles: ["Hoodie <&> Co"],
  productIds: [HOODIE],
  variants: 2,
  missing: { hsCode: 2, customsDescription: 2, material: 2, countryOfOrigin: 1, weightGrams: 2 },
  hints: {
    hsCode: [{ value: "8714100000", n: 95, own: false }],
    customsDescription: [
      { value: "Cotton hoodie", n: 4, own: true },
      { value: "Goods", n: 1, own: true, shared: true },
    ],
    material: [{ value: "Cotton", n: 5, own: true }],
  },
  knownWeights: [],
  withoutWeight: ["S", "M"],
  withoutWeightMore: 0,
  materialAsk: null,
};
const WEIGHT_ONLY: ProductAnswerGroup = { ...HOODIE_GROUP, key: "00000000-0000-4000-8000-000000000002", titles: ["Sticker"], variants: 1, missing: { weightGrams: 1 }, hints: {}, withoutWeight: ["Sticker"] };

interface Props {
  groups?: ProductAnswerGroup[];
  canManage?: boolean;
  result?: ProductAnswerResult;
  pendingKey?: string | null;
}
async function render(locale: Locale, { groups = [BARS, HOODIE_GROUP, WEIGHT_ONLY], canManage = true, result, pendingKey = null }: Props = {}): Promise<string> {
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale }),
      Component: Outlet,
      children: [
        {
          id: "routes/demo-layout",
          path: "demo",
          loader: () => ({ basePath: "/demo", actor: { permissions: [] } }),
          Component: Outlet,
          children: [{ id: "page", path: "settings", Component: () => h(ProductAnswers, { groups, canManage, result, pendingKey }) }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request("http://localhost/demo/settings?tab=readiness"));
  if (context instanceof Response) throw new Error("unexpected response");
  const html = renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context, hydrate: false }));
  expect(html).not.toMatch(/productAnswers\.|settings\.|\{[a-zA-Z]+[,}]|undefined|NaN|\[object/);
  return html.replace(/<!-- -->/g, "");
}
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
/** Блоки за групами: ключ → розмітка. */
const blocks = (html: string) =>
  new Map(
    html
      .split('data-product-answer="')
      .slice(1)
      .map((part) => [part.slice(0, part.indexOf('"')), part.slice(part.indexOf(">") + 1)]),
  );
const inputs = (html: string) => [...html.matchAll(/<input [^>]*>/g)].map((m) => m[0]);
const attr = (tag: string, name: string) => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] ?? null;

describe("texts", () => {
  it("every field, reason of the question, error and note has a text in both languages", () => {
    const keys = [
      ...PRODUCT_ANSWER_FIELDS.flatMap((f) => [`productAnswers.field.${f}`, `productAnswers.invalid.${f}`, `productAnswers.${f}.label`]),
      ...[...WHEELIE_BAR_ASK_REASONS, "cleared"].map((r) => `productAnswers.materialAsk.${r}`),
      ...["nothing_entered", "invalid", "changed", "nothing_to_fill"].map((r) => `productAnswers.error.${r}`),
    ];
    for (const locale of LOCALES) expect(keys.filter((k) => !(k in DICTIONARIES[locale])), locale).toEqual([]);
  });

  it("no hint is called correct and an optional weight is never called missing", async () => {
    for (const locale of LOCALES) {
      const texts = Object.entries(DICTIONARIES[locale]).filter(([k]) => k.startsWith("productAnswers.")).map(([, v]) => v);
      expect(texts.join("\n")).not.toMatch(/достовірн|перевірений код|verified code|confirmed by Nova Post/i);
      const html = await render(locale, { groups: [WEIGHT_ONLY] });
      const t = makeT(locale);
      expect(html).toContain(escape(t("productAnswers.optional", { fields: t("productAnswers.field.weightGrams") })));
      expect(html).not.toContain(t("productAnswers.missing", { fields: "" }).trim());
    }
  });
});

describe("the block", () => {
  for (const locale of LOCALES) {
    it(`one collapsible block per group, only the first is open; only the missing fields are asked (${locale})`, async () => {
      const html = await render(locale);
      const t = makeT(locale);
      const b = blocks(html);
      expect([...b.keys()]).toEqual([WHEELIE_BAR_GROUP, HOODIE, WEIGHT_ONLY.key]);
      expect([...b.values()].map((x) => /<details[^>]* open/.test(x))).toEqual([true, false, false]);
      expect(html.match(/<form/g)).toHaveLength(3);
      expect(html.match(/type="submit"/g)).toHaveLength(3);

      const names = (block: string) => [...new Set(inputs(block).filter((i) => attr(i, "type") !== "hidden").map((i) => attr(i, "name")))];
      expect(names(b.get(WHEELIE_BAR_GROUP)!)).toEqual(["hsCode", "hsCodeOther", "customsDescription", "weightGrams"]);
      expect(names(b.get(HOODIE)!)).toEqual(["hsCode", "hsCodeOther", "customsDescription", "material", "countryOfOrigin", "weightGrams"]);
      expect(names(b.get(WEIGHT_ONLY.key)!)).toEqual(["weightGrams"]);

      const bars = b.get(WHEELIE_BAR_GROUP)!;
      expect(bars).toContain(t("productAnswers.group.wheelieBar"));
      expect(bars).toContain(t("productAnswers.group.products", { titles: BARS.titles.join(", ") }));
      // Опис уже стоїть у полі, а бракує його 33 варіантам: стільки й запише кнопка, доки не вибрано HS-код (бракує 35).
      expect(bars).toContain(t("productAnswers.save", { count: 33 }));
      expect(await render(locale, { groups: [{ ...BARS, hints: { hsCode: BARS.hints.hsCode } }] })).toContain(t("productAnswers.save", { count: 35 }));
      expect(b.get(HOODIE)).toContain("Hoodie &lt;&amp;&gt; Co");
      expect(b.get(HOODIE)).toContain(t("productAnswers.save", { count: 2 }));
    });
  }

  it("the form sends what the server reads", async () => {
    const tags = inputs(blocks(await render("uk")).get(WHEELIE_BAR_GROUP)!).filter((i) => attr(i, "type") === "hidden");
    const sent = Object.fromEntries(tags.map((i) => [attr(i, "name"), attr(i, "value")]));
    expect(sent).toMatchObject({ intent: "saveProductAnswers", group: WHEELIE_BAR_GROUP, products: BARS.productIds.join(",") });
    expect(decodeExpected(sent.expected!)).toEqual(BARS.missing);
  });

  it("an HS code is never chosen in advance; hints say how often and where they were used", async () => {
    const b = blocks(await render("uk"));
    const bars = b.get(WHEELIE_BAR_GROUP)!;
    const radios = inputs(bars).filter((i) => attr(i, "type") === "radio");
    expect(radios.map((i) => attr(i, "value"))).toEqual(["8714100000", "87141000", "other", "skip"]);
    expect(inputs([...b.values()].join("")).filter((i) => / checked/.test(i))).toEqual([]);
    expect(inputs(bars).find((i) => attr(i, "name") === "hsCodeOther")).toContain('value=""');
    expect(bars).toContain("у ваших накладних: 83 рядки");
    // 8 цифр: Канаді й Молдові потрібно 10 — сказано поруч із таким кодом і лише з ним.
    expect(bars.match(/· для Канади й Молдови потрібно 10 цифр/g)).toHaveLength(1);
    const hoodie = b.get(HOODIE)!;
    expect(bars).toContain("Це підказка: правильний код обираєте ви.");
    expect(hoodie).toContain("у решті накладних: 95 рядків");
    expect(hoodie).toContain("Для цих товарів коду у ваших накладних не знайдено.");
    // Без підказок — просто поле коду.
    const plain = await render("uk", { groups: [{ ...HOODIE_GROUP, hints: {} }] });
    expect(inputs(plain).filter((i) => attr(i, "type") === "radio")).toEqual([]);
    expect(inputs(plain).find((i) => attr(i, "name") === "hsCodeOther")).toContain('inputMode="numeric"');
  });

  it("the only description of the owner's waybills is shown in the field with an explanation; several are buttons", async () => {
    const b = blocks(await render("uk"));
    const bars = b.get(WHEELIE_BAR_GROUP)!;
    expect(inputs(bars).find((i) => attr(i, "name") === "customsDescription")).toContain('value="Metal wheelie bar"');
    expect(bars).toContain("Опис узято з ваших накладних (41 рядок). Перевірте його: він запишеться, лише коли натиснете кнопку внизу.");
    const hoodie = b.get(HOODIE)!;
    expect(inputs(hoodie).find((i) => attr(i, "name") === "customsDescription")).toContain('value=""');
    for (const value of ["Cotton hoodie", "Goods", "Cotton"]) expect(hoodie).toMatch(new RegExp(`<button[^>]*type="button"[^>]*><span class="ot-button__label">${value}</span>`));
    // Значення, яке стоїть і в інших товарів (можливо, загальне в іншому застосунку), — із проханням перевірити.
    expect(hoodie).toContain("у ваших накладних: 1 рядок; те саме стоїть і в інших товарів — перевірте");
    expect(hoodie.match(/те саме стоїть/g)).toHaveLength(1);
    // Матеріал наперед не вписано.
    expect(inputs(hoodie).find((i) => attr(i, "name") === "material")).toContain('value=""');
  });

  it("a doubtful WHEELIE BAR: why Steel was not written, and Steel as one tap", async () => {
    for (const locale of LOCALES) {
      const t = makeT(locale);
      for (const materialAsk of [...WHEELIE_BAR_ASK_REASONS, "cleared"]) {
        const html = await render(locale, { groups: [{ ...HOODIE_GROUP, missing: { material: 1 }, hints: {}, materialAsk }] });
        expect(html).toContain(escape(`${t(`productAnswers.materialAsk.${materialAsk}`)} ${t("productAnswers.materialAskHelp")}`));
        expect(html).toContain('<span class="ot-button__label">Steel</span>');
      }
    }
    // Сталь уже є серед підказок — другої кнопки немає.
    const html = await render("uk", { groups: [{ ...HOODIE_GROUP, missing: { material: 1 }, hints: { material: [{ value: "steel", n: 2, own: true }] }, materialAsk: "accessory" }] });
    expect(html.match(/ot-button__label">steel/gi)).toHaveLength(1);
  });

  it("weight: optional, names the variants, known weights, one weight for all, a link to «Products»", async () => {
    const b = blocks(await render("uk"));
    const bars = b.get(WHEELIE_BAR_GROUP)!;
    expect(bars).toContain("Вага одного товару — необов&#x27;язково, якщо зважуєте посилку");
    expect(bars).toContain("Одна вага запишеться одразу 21 варіанту. Якщо моделі важать по-різному, залиште поле порожнім");
    expect(bars).toContain("Без ваги: ONE TUNNE WHEELIE BAR A — Model 1, ONE TUNNE WHEELIE BAR B і ще 9 варіантів.");
    expect(bars).toContain("Вага решти варіантів: 1,8 кг, 2,15 кг.");
    expect(bars).toContain('href="/demo/products?q=WHEELIE%20BAR"');
    expect(inputs(bars).find((i) => attr(i, "name") === "weightGrams")).toContain('inputMode="numeric"');
    expect(b.get(HOODIE)).toContain("Без ваги: S, M.");
    expect(b.get(HOODIE)).toContain('href="/demo/products?q=Hoodie%20%3C%26%3E%20Co"');
    const single = b.get(WEIGHT_ONLY.key)!;
    expect(single).toContain("У грамах: 1,8 кг — це 1800.");
    expect(single).not.toMatch(/Без ваги|Одна вага запишеться|Вага решти|products\?q=/);
    // Без ваги всі варіанти всіх WHEELIE BAR: назви товарів уже є на початку блоку, другий раз не повторюються.
    const all = await render("uk", { groups: [{ ...BARS, missing: { weightGrams: 35 }, hints: {}, knownWeights: [], withoutWeight: BARS.titles, withoutWeightMore: 0 }] });
    expect(all).toContain("Без ваги — усі ці варіанти.");
    expect(all.match(/ONE TUNNE WHEELIE BAR A/g)).toHaveLength(1);
  });
});

describe("results", () => {
  const ok: ProductAnswerResult = { ok: true, key: HOODIE, filled: { hsCode: 2, weightGrams: 1 }, revalidated: 3 };

  it("saved: what and for how many variants, next to the button of the same group, which stays open", async () => {
    const uk = await render("uk", { result: ok });
    const b = blocks(uk);
    expect(b.get(HOODIE)).toContain("Записано: HS-код — 2 варіанти, вага — 1 варіант. Замовлень із цими товарами перевірено ще раз: 3.");
    expect(b.get(HOODIE)).toMatch(/<details[^>]* open/);
    expect(uk.match(/ot-banner--success/g)).toHaveLength(1);
    expect(await render("en", { result: ok })).toContain("Saved: HS code — 2 variants, weight — 1 variant. Orders with these products checked again: 3.");
  });

  it("the group is complete and gone: the result stays above the list, also when nothing is left to answer", async () => {
    const above = await render("uk", { groups: [BARS], result: ok });
    expect(above.indexOf("Записано:")).toBeGreaterThan(-1);
    expect(above.indexOf("Записано:")).toBeLessThan(above.indexOf("data-product-answer"));
    const alone = await render("uk", { groups: [], result: { ...ok, revalidated: 0 } });
    expect(alone).toContain("Записано: HS-код — 2 варіанти, вага — 1 варіант.");
    expect(alone).not.toMatch(/<form|перевірено ще раз|Одна відповідь/);
  });

  it("every refusal is explained in plain words; a wrong field is marked", async () => {
    for (const locale of LOCALES) {
      const t = makeT(locale);
      for (const reason of ["nothing_entered", "changed", "nothing_to_fill"] as const) {
        const html = await render(locale, { result: { ok: false, key: HOODIE, reason } });
        expect(blocks(html).get(HOODIE)).toContain(escape(t(`productAnswers.error.${reason}`)));
        expect(html).not.toContain('aria-invalid="true"');
      }
      for (const field of PRODUCT_ANSWER_FIELDS) {
        const block = blocks(await render(locale, { result: { ok: false, key: HOODIE, reason: "invalid", field } })).get(HOODIE)!;
        // Пояснення — і під полем, і біля кнопки (на телефоні поле може бути за межами екрана).
        const why = t(`productAnswers.invalid.${field}`);
        expect(block).toContain(escape(`${t("productAnswers.error.invalid", { field: t(`productAnswers.field.${field}`) })} ${why}`));
        expect(block.split(escape(why))).toHaveLength(3);
        expect(inputs(block).filter((i) => attr(i, "aria-invalid") === "true").map((i) => attr(i, "name"))).toEqual([field === "hsCode" ? "hsCodeOther" : field]);
      }
      // Форму зіпсовано (ключа групи немає): пояснення — над списком.
      expect(await render(locale, { result: { ok: false, key: null, reason: "changed" } })).toContain(escape(t("productAnswers.error.changed")));
    }
  });

  it("while an answer is being saved its button shows it and the other buttons wait", async () => {
    const b = blocks(await render("uk", { pendingKey: HOODIE }));
    const submit = (key: string) => /<button[^>]*type="submit"[^>]*>/.exec(b.get(key)!)![0];
    expect(submit(HOODIE)).toContain('aria-busy="true"');
    expect(submit(WHEELIE_BAR_GROUP)).toContain("disabled");
    expect(submit(WHEELIE_BAR_GROUP)).not.toContain("aria-busy=\"true\"");
  });

  it("nobody but the owner gets a form; nothing to ask — nothing on the page", async () => {
    for (const locale of LOCALES) {
      const html = await render(locale, { canManage: false });
      expect(html).toContain(makeT(locale)("productAnswers.readOnly"));
      expect(html).toContain(makeT(locale)("productAnswers.group.wheelieBar"));
      expect(html).not.toMatch(/<form|<input|<button/);
      expect(await render(locale, { groups: [] })).toBe("");
    }
  });
});
