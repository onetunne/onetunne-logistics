import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { auditLog, packagingMaterials, settings, settingsHistory } from "~/db/schema";
import { makeActor, SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { NovaGlobalAdapter } from "~/integrations/carriers/nova-global";
import { createCarrierRegistry } from "~/integrations/carriers/registry";
import type { CarrierAdapter } from "~/integrations/carriers/types";
import { writeAudit } from "~/modules/audit/audit.server";
import { TRACKING_LINK_TEMPLATE } from "~/modules/autoconfig/rules-settings.server";
import { REVIEW_STATE_FORMAT, type SavedWaybillReview } from "~/modules/carrier-review/review-state.server";
import { writeAppState } from "~/modules/settings/app-state.server";
import { DEFAULT_SETTINGS, type SettingsKey, type SettingsValue } from "~/modules/settings/schema";
import { getSetting, loadSettings, updateSetting } from "~/modules/settings/settings.server";
import type { RequestContext } from "~/server/types";
import { outcomeWith } from "../carriers/nova-post-review-fixture";
import { OWNER, createTestEnv, type TestEnv } from "../helpers";

/**
 * Форми «Налаштувань» чесні: порожнє необов'язкове поле саме каже, що воно необов'язкове; рідко потрібні поля згорнуто, але
 * їхні збережені значення не губляться; заповнене застосунком так і підписано; жовтим — лише зламане, чим магазин справді
 * користується. Сторінка справжня (loader, action, серверний рендер), база — PGlite, дані вигадані.
 */
const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NOVA_POST: CarrierAdapter = {
  code: "nova_post",
  displayName: "Nova Post",
  mode: "live",
  capabilities: {
    rates: true,
    availability: false,
    createShipment: false,
    updateShipment: false,
    cancelShipment: false,
    documents: false,
    tracking: true,
    returns: false,
    findByReference: false,
    referenceLookupAuthoritative: false,
  },
  createShipment: async () => {
    throw new Error("must not be called");
  },
  findShipmentByReference: async () => ({ found: false, authoritative: false }),
  cancelShipment: async () => ({ cancelled: false }),
};

/** Працівник із правом бачити налаштування (зберігати не може). */
const MANAGER = makeActor({ id: "test-manager", displayName: "Manager", role: "staff", overrides: { grant: ["settings.view"] } });

const COMPANY = "ТОВ «Приклад»";
const DIVISION: NonNullable<SettingsValue<"shipper">["senderDivision"]> = {
  id: 990001,
  number: "90001/1",
  name: "Тестове відділення №1",
  address: "вул. Тестова, 1",
  settlement: "Демо-місто",
  settlementId: 900001,
  countryCode: "UA",
  category: "PostBranch",
  maxWeightGrams: 30000,
  selectedAt: "2026-12-01T10:00:00.000Z",
};
/** Усі поля заповнено — і ті, яких форма не показує. */
const SHIPPER: SettingsValue<"shipper"> = {
  senderType: "organization",
  senderDivision: DIVISION,
  companyName: COMPANY,
  contactName: "Тест Тестовий",
  phone: "+380670000000",
  email: "sender@example.com",
  countryCode: "UA",
  city: "Демо-місто",
  postalCode: "00001",
  address1: "вул. Тестова, 1",
  address2: "офіс 2",
  warehouseName: "Тестовий склад",
  carrierBranch: "Стара назва відділення",
  taxId: "0000000000",
  eori: "UA00000000",
  ioss: "IM0000000000",
};

let env: TestEnv;
let page: typeof import("~/pages/settings");

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  page = await import("~/pages/settings");
});

afterAll(async () => {
  await env.close();
});

beforeEach(async () => {
  await env.handle.db.delete(settingsHistory);
  await env.handle.db.delete(settings);
  await env.handle.db.delete(auditLog);
  await env.handle.db.delete(packagingMaterials);
  use();
});

/** Хто відкрив сторінку і через якого перевізника працює магазин (типово — Nova Post; "test" — тестовий перевізник демо). */
function use(opts: { actor?: Actor; carriers?: RequestContext["carriers"] | "test" } = {}) {
  const ctx = env.ctx(opts.actor ?? OWNER);
  const carriers = opts.carriers === "test" ? ctx.carriers : (opts.carriers ?? createCarrierRegistry([NOVA_POST], "nova_post"));
  m.ctx = { ...ctx, basePath: "/demo", locale: "uk", carriers };
}

const uk = (key: string, params: Record<string, string | number> = {}) =>
  Object.entries(params).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), DICTIONARIES.uk[key]!);

async function save<K extends SettingsKey>(key: K, patch: Partial<SettingsValue<K>>): Promise<void> {
  const { values, versions } = await loadSettings(env.handle.db);
  const r = await updateSetting(env.handle.db, OWNER, key, { ...values[key], ...patch }, versions[key]);
  if (!r.ok) throw new Error(`save ${key}: ${JSON.stringify(r.fieldErrors)}`);
}

const url = (tab: string) => `http://localhost/demo/settings?tab=${tab}`;
type Entries = [name: string, value: string][];

function formData(entries: Entries): FormData {
  const body = new FormData();
  for (const [k, v] of entries) body.append(k, v);
  return body;
}

async function load(tab: string) {
  return page.loader({ request: new Request(url(tab)), params: {}, context: {} } as never);
}

async function act(entries: Entries) {
  return page.action({ request: new Request(url("all"), { method: "POST", body: formData(entries) }), params: {}, context: {} } as never);
}

/** Серверний рендер вкладки (entries — відповідь на надіслану форму). Без даних гідратації — лише те, що бачить людина. */
async function render(tab: string, entries?: Entries): Promise<string> {
  const actor = m.ctx!.actor;
  const shell: ShellData = {
    mode: "demo",
    basePath: "/demo",
    actor: { id: actor.id, displayName: actor.displayName, role: actor.role, permissions: [...actor.permissions] },
    nav: [],
    automation: { mode: "manual", globalPause: false },
    openProblems: 0,
    demo: null,
  };
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale: "uk" }),
      Component: Outlet,
      children: [
        {
          id: "routes/demo-layout",
          path: "demo",
          loader: () => shell,
          Component: Outlet,
          children: [{ id: "demo-settings", path: "settings", loader: page.loader, action: page.action, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request(url(tab), { method: entries ? "POST" : "GET", body: entries ? formData(entries) : undefined }));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  const router = createStaticRouter(handler.dataRoutes, context);
  return renderToString(h(StaticRouterProvider, { router, context })).replace(/<script[\s\S]*?<\/script>/g, "");
}

const decode = (s: string) =>
  s.replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const text = (html: string) => decode(html.replace(/<!-- -->/g, "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
const attr = (tag: string, name: string) => {
  const found = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return found ? decode(found[1]!) : null;
};

/** Що надішле браузер: усі поля форми з цим intent, також зі згорнутого блока (<details> їх не вимикає). */
function submitted(html: string, intent: string): Entries {
  const form = html
    .split("<form")
    .slice(1)
    .map((f) => f.slice(0, f.indexOf("</form>")))
    .find((f) => f.includes(`value="${intent}"`));
  if (!form) throw new Error(`no form ${intent}`);
  const out: Entries = [];
  for (const [tag, options] of form.matchAll(/<input[^>]*>|<select[^>]*>([\s\S]*?)<\/select>/g)) {
    const name = attr(tag, "name");
    if (!name || attr(tag.slice(0, tag.indexOf(">") + 1), "disabled") !== null) continue;
    if (options !== undefined) {
      const all = [...options.matchAll(/<option[^>]*>/g)].map((o) => o[0]);
      out.push([name, attr(all.find((o) => attr(o, "selected") !== null) ?? all[0] ?? "", "value") ?? ""]);
    } else if (attr(tag, "type") !== "checkbox" || attr(tag, "checked") !== null) {
      out.push([name, attr(tag, "value") ?? (attr(tag, "type") === "checkbox" ? "on" : "")]);
    }
  }
  return out;
}

const names = (entries: Entries) => entries.map(([name]) => name);
const change = (entries: Entries, patch: Record<string, string>): Entries => entries.map(([k, v]) => [k, patch[k] ?? v]);

/** Підказка під полем (aria-describedby). */
function help(html: string, name: string): string {
  const tag = [...html.matchAll(/<(?:input|select)[^>]*>/g)].map((x) => x[0]).find((x) => attr(x, "name") === name && attr(x, "type") !== "hidden");
  if (!tag) throw new Error(`no field ${name}`);
  const found = new RegExp(`id="${attr(tag, "id")}-help"[^>]*>([\\s\\S]*?)</div>`).exec(html);
  return found ? text(found[1]!) : "";
}

/** Згорнутий блок за заголовком. */
function folded(html: string, title: string): { open: boolean; html: string } {
  for (const part of html.split("<details").slice(1)) {
    const block = part.slice(0, part.indexOf("</details>"));
    if (text(block.slice(block.indexOf("<summary"), block.indexOf("</summary>"))) === title) {
      return { open: attr(block.slice(0, block.indexOf(">")), "open") !== null, html: block };
    }
  }
  throw new Error(`no folded block ${title}`);
}

/** Картка сторінки за заголовком (вкладку «Перевізники» ділять кілька розділів). */
function card(html: string, titleKey: string): string {
  const found = html.split('<section class="ot-card').find((c) => text(/<h2[^>]*>([\s\S]*?)<\/h2>/.exec(c)?.[1] ?? "") === uk(titleKey));
  if (!found) throw new Error(`no card ${titleKey}`);
  return found;
}

const warnings = (html: string) => [...html.matchAll(/ot-(?:banner|badge)--(?:warning|critical)/g)].length;

describe("«Дані відправника»", () => {
  it("поля, яких форма не показує, зберігають значення; очистити можна лише показане поле", async () => {
    await save("shipper", SHIPPER);
    const entries = submitted(await render("sender"), "saveShipper");
    // «Склад» не показується ніколи, текстове відділення — доки вибрано відділення з довідника; згорнуті поля надсилаються.
    expect(names(entries)).not.toContain("warehouseName");
    expect(names(entries)).not.toContain("carrierBranch");
    expect(names(entries)).toEqual(expect.arrayContaining(["postalCode", "address1", "address2", "eori", "ioss"]));

    expect(await act(change(entries, { city: "Інше місто" }))).toMatchObject({ ok: true });
    expect(await getSetting(env.handle.db, "shipper")).toEqual({ ...SHIPPER, city: "Інше місто" });

    // Порожнє значення надісланого поля — очищення, а не «немає в формі».
    expect(await act(change(submitted(await render("sender"), "saveShipper"), { eori: "", address2: "" }))).toMatchObject({ ok: true });
    expect(await getSetting(env.handle.db, "shipper")).toEqual({ ...SHIPPER, city: "Інше місто", eori: "", address2: "" });
  });

  it("кожне порожнє поле каже, чи воно потрібне: для Nova Post і для тестового перевізника демо", async () => {
    for (const carriers of [undefined, "test"] as const) {
      use({ carriers });
      const html = await render("sender");
      const required: readonly string[] = (await load("sender")).options.requiredShipperFields;
      const fields = names(submitted(html, "saveShipper")).filter((n) => !["intent", "expectedVersion", "senderType"].includes(n));
      expect(fields).toEqual(expect.arrayContaining(["companyName", "email", "address2", "carrierBranch", "taxId", "ioss"]));
      for (const name of fields) {
        const expected = required.includes(name) ? /^Потрібно для накладної\./ : name === "taxId" ? /^Бажано: / : /^Необов’язково/;
        expect(help(html, name), `${carriers ?? "nova_post"} ${name}`).toMatch(expected);
      }
    }
  });

  it("рідко потрібні поля згорнуто; з відділенням з довідника — також адресу, з поясненням чому", async () => {
    const title = uk("settings.shipper.extraTitle");
    let extra = folded(await render("sender"), title);
    expect(extra.open).toBe(false);
    expect([...extra.html.matchAll(/\sname="([^"]+)"/g)].map((x) => x[1])).toEqual(["eori", "ioss"]);

    await save("shipper", SHIPPER);
    const html = await render("sender");
    extra = folded(html, title);
    expect([...extra.html.matchAll(/\sname="([^"]+)"/g)].map((x) => x[1])).toEqual(["postalCode", "address1", "address2", "eori", "ioss"]);
    expect(help(html, "address1")).toBe(uk("settings.shipper.optional.division", { number: DIVISION.number }));
    expect(warnings(card(html, "settings.shipper.title"))).toBe(0);

    // Помилку в згорнутому полі видно одразу: блок відкрито, а його заголовок каже про неї, навіть якщо блок згорнули.
    const wrong = folded(await render("sender", change(submitted(html, "saveShipper"), { ioss: "123" })), uk("settings.shipper.extraError"));
    expect(wrong.open).toBe(true);
    expect(text(wrong.html)).toContain(uk("settings.error.ioss"));
  });

  it("приватна особа: реквізити організації не потрібні", async () => {
    await save("shipper", { ...SHIPPER, senderType: "private", companyName: "", taxId: "" });
    const html = await render("sender");
    for (const name of ["companyName", "taxId"]) expect(help(html, name)).toMatch(new RegExp(`^${uk("settings.shipper.optional.private")}`));
    expect((await load("sender")).shipper.missing).toEqual([]);
  });

  it("email потрібен лише для Nova Post: без нього міжнародну накладну не приймають", async () => {
    await save("shipper", { ...SHIPPER, email: "" });
    expect((await load("sender")).shipper.missing).toEqual(["email"]);
    expect(text(card(await render("sender"), "settings.shipper.title"))).toContain(
      uk("settings.shipper.missing.body", { fields: uk("settings.shipper.field.email") }),
    );
    use({ carriers: "test" });
    expect((await load("sender")).shipper.missing).toEqual([]);
  });

  it("назва компанії така сама, як у накладних Nova Post, — позначка лише для власника", async () => {
    const review: SavedWaybillReview = { last: outcomeWith((o) => void (o.review.legalSender = { name: COMPANY, waybills: 80 })), failure: null };
    await save("shipper", SHIPPER);
    await writeAppState(env.handle.db, { key: "state.nova_post_review", format: REVIEW_STATE_FORMAT, shop: null }, review, {
      now: new Date(),
      actorId: SYSTEM_ACTOR.id,
    });
    expect(help(await render("sender"), "companyName")).toBe(`${uk("settings.shipper.requiredForWaybill")} ${uk("settings.shipper.matchesWaybills")}`);
    // Сам результат звірки на цю вкладку не надсилається.
    expect((await load("sender")).novaPostReview).toBeNull();

    use({ actor: MANAGER });
    const staff = await load("sender");
    expect(staff.shipper.companyMatchesWaybills).toBe(false);
    expect(staff.novaPostReview).toBeNull();
    expect(help(await render("sender"), "companyName")).toBe(uk("settings.shipper.requiredForWaybill"));

    use();
    await save("shipper", { companyName: "Інша назва" });
    expect((await load("sender")).shipper.companyMatchesWaybills).toBe(false);
  });
});

describe("Ціни доставки в Checkout", () => {
  const CHECKOUT = "settings.checkoutRates.title";
  const CHECK = "settings.novaPost.check.title";

  it("вимкнені: жодного попередження й порожнього рядка курсу, налаштування згорнуто", async () => {
    const html = await render("carriers");
    const rates = card(html, CHECKOUT);
    expect(warnings(rates)).toBe(0);
    expect(text(rates)).toContain(uk("settings.checkoutRates.unused"));
    const setUp = folded(rates, uk("settings.checkoutRates.setUp"));
    expect(setUp.open).toBe(false);
    expect(names(submitted(html, "saveCheckoutRates"))).not.toContain("fxCurrency");
    expect(help(setUp.html, "serviceName")).toMatch(/^Необов’язково/);

    const check = card(html, CHECK);
    expect(warnings(check)).toBe(0);
    expect(text(check)).toContain(uk("settings.novaPost.tariff.optional"));
    expect(text(check)).toContain(uk("settings.optional"));
  });

  it("форма у згорнутому блоці не змінює збережених курсів; без курсів зберігає порожній перелік", async () => {
    const fxRates = [
      { currency: "EUR", rate: "45.50" },
      { currency: "USD", rate: "41.2" },
    ];
    expect(await act(change(submitted(await render("carriers"), "saveCheckoutRates"), { markupPercent: "5" }))).toMatchObject({ ok: true });
    expect(await getSetting(env.handle.db, "checkoutRates")).toEqual({ ...DEFAULT_SETTINGS.checkoutRates, markupPercent: 5 });

    await save("checkoutRates", { fxRates });
    expect(await act(change(submitted(await render("carriers"), "saveCheckoutRates"), { markupPercent: "7" }))).toMatchObject({ ok: true });
    expect(await getSetting(env.handle.db, "checkoutRates")).toMatchObject({ enabled: false, markupPercent: 7, fxRates });
  });

  it("відповідь на дію видно одразу: блок відкрито", async () => {
    const wrong = await render("carriers", change(submitted(await render("carriers"), "saveCheckoutRates"), { markupPercent: "999999" }));
    expect(folded(card(wrong, CHECKOUT), uk("settings.checkoutRates.setUp")).open).toBe(true);
  });

  it("увімкнені, але зламані: жовте попередження каже, що покупці тарифів не бачать", async () => {
    await save("checkoutRates", { enabled: true });
    let html = await render("carriers");
    expect(card(html, CHECKOUT)).toContain("ot-banner--warning");
    expect(text(card(html, CHECKOUT))).toContain(uk("settings.checkoutRates.broken.tariff_not_fixed"));
    expect(text(card(html, CHECK))).toContain(uk("settings.novaPost.tariff.notConfirmed"));
    expect(warnings(card(html, CHECK))).toBe(2);

    await save("novaPost", { deliveryType: "standard" });
    html = await render("carriers");
    expect(text(card(html, CHECKOUT))).toContain(uk("settings.checkoutRates.broken.tariff_not_confirmed"));

    const { tariffCurrency, payerContractNumber } = DEFAULT_SETTINGS.novaPost;
    await save("novaPost", {
      tariffConfirmation: { confirmedAt: "2026-12-01T10:00:00.000Z", confirmedBy: OWNER.id, tariffCurrency, payerContractNumber, deliveryType: "standard" },
    });
    html = await render("carriers");
    expect(warnings(card(html, CHECKOUT))).toBe(0);
    expect(warnings(card(html, CHECK))).toBe(0);
  });
});

describe("«Відстеження»", () => {
  it("адреса сторінки, яку вписав застосунок, так і підписана; порожня — необов'язкова", async () => {
    const auto = uk("settings.autoFilled");
    expect(help(await render("carriers"), "trackingUrlTemplate")).toBe(uk("settings.tracking.trackingUrlTemplateHelp"));
    expect(uk("settings.tracking.trackingUrlTemplateHelp")).toContain("Необов’язково");
    await save("tracking", { trackingUrlTemplate: TRACKING_LINK_TEMPLATE });
    expect(help(await render("carriers"), "trackingUrlTemplate")).toMatch(new RegExp(`^${auto}`));
    await save("tracking", { trackingUrlTemplate: "https://example.com/track/{number}" });
    expect(help(await render("carriers"), "trackingUrlTemplate")).not.toContain(auto);
  });

  it("увімкнені листи клієнтам — вибір власника, а не поломка", async () => {
    await save("tracking", { notifyCustomer: true });
    const tracking = card(await render("carriers"), "settings.tracking.title");
    expect(text(tracking)).toContain(uk("settings.tracking.notifyWarning"));
    expect(warnings(tracking)).toBe(0);
  });
});

describe("«Інтеграції»", () => {
  const block = async () => card(await render("integrations"), "settings.integrations.title");

  it("перевізник, через якого магазин не працює, — без попередження; не налаштований основний — жовтим", async () => {
    use({ carriers: createCarrierRegistry([new NovaGlobalAdapter(), NOVA_POST], "nova_post") });
    const unused = await block();
    expect(text(unused)).toContain(uk("settings.integrations.carrier.unused"));
    expect(warnings(unused)).toBe(0);
    // Рядок ШІ-асистента теж не виглядає недоробленим: без «Етап 7» і «ключ не налаштовано».
    expect(text(unused)).toContain(uk("settings.integrations.assistant.planned"));
    expect(text(unused)).not.toMatch(/Етап \d/);

    use({ carriers: createCarrierRegistry([new NovaGlobalAdapter()], "nova_global") });
    const broken = await block();
    expect(text(broken)).toContain(uk("settings.integrations.carrier.notConfigured"));
    expect(warnings(broken)).toBe(1);
  });
});

describe("Коробки й габарити", () => {
  it("габарити не налаштовано — нейтральна позначка «Необов’язково» з поясненням", async () => {
    const html = card(await render("dimensions"), "settingsTabs.dimensions.title");
    expect(warnings(html)).toBe(0);
    expect(text(html)).toContain(`${uk("settings.optional")} ${uk("settingsTabs.dimensions.notMapped")}`);
    const mapped = { ...DEFAULT_SETTINGS.warehouse.shopifyDimensions, namespace: "custom", lengthKey: "length", widthKey: "width", heightKey: "height" };
    await save("warehouse", { shopifyDimensions: mapped });
    expect(text(card(await render("dimensions"), "settingsTabs.dimensions.title"))).toContain(uk("settingsTabs.dimensions.mapped"));
  });

  it("коробка без ваги тари: пояснення, чому це не помилка; з вагою — пояснення немає", async () => {
    const box = { code: "test-box", name: "Тестова коробка", kind: "box", innerLengthMm: 200, innerWidthMm: 150, innerHeightMm: 100 } as const;
    await env.handle.db.insert(packagingMaterials).values(box);
    expect(text(card(await render("packaging"), "settingsTabs.boxes.title"))).toContain(uk("settingsTabs.boxes.tareOptional"));
    await env.handle.db.update(packagingMaterials).set({ tareWeightGrams: 90 });
    expect(text(card(await render("packaging"), "settingsTabs.boxes.title"))).not.toContain(uk("settingsTabs.boxes.tareOptional"));
  });
});

describe("«Історія дій»", () => {
  const rows = async () =>
    [...(await render("history")).matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].slice(1).map((x) => text(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/.exec(x[1]!)?.[1] ?? ""));

  it("зміни, які застосунок зробив сам, — словами; дії людей і невідомі дії — кодом", async () => {
    const db = env.handle.db;
    const filled = (what: string) => uk("settingsTabs.history.auto.filled", { what });
    const cases: [action: string, type: string, id: string | null, expected: string][] = [
      ["settings.update", "settings", "tracking", filled("Відстеження")],
      ["settings.update", "settings", "shipper", filled("Відправник")],
      ["settings.update", "settings", "warehouse", filled("Склад")],
      ["settings.update", "settings", "finance", filled("Фінанси")],
      // Довгий ключ розділу в переліку скорочено — назва загальна, а не обрізок ключа.
      ["settings.update", "settings", "checkoutRates", filled(uk("settingsTabs.history.auto.settings"))],
      ["settings.update", "settings", "telegram", uk("settingsTabs.history.auto.changed", { what: "Telegram" })],
      ["country_rule.verified", "country_rule", "DE", uk("settingsTabs.history.auto.country_rule.verified", { ref: "DE" })],
      ["country_rule.update", "country_rule", "GR", uk("settingsTabs.history.auto.country_rule.update", { ref: "GR" })],
      ["product.customs_updated", "variant", "00000000-0000-4000-8000-000000000001", uk("settingsTabs.history.auto.product.customs_updated")],
      ["nova_post.sender_values_applied", "carrier", "nova_post", uk("settingsTabs.history.auto.nova_post.sender_values_applied")],
      ["nova_post.waybill_review_applied", "carrier", "nova_post", uk("settingsTabs.history.auto.nova_post.waybill_review_applied")],
      ["nova_post.waybill_review", "carrier", "nova_post", uk("settingsTabs.history.auto.nova_post.waybill_review")],
      ["inventory_sync.location_auto_selected", "warehouse", null, uk("settingsTabs.history.auto.inventory_sync.location_auto_selected")],
      ["shopify.orders_check", "shop", "example.myshopify.com", uk("settingsTabs.history.auto.shopify.orders_check")],
      ["inventory_sync.push_run", "warehouse", null, "inventory_sync.push_run"],
    ];
    for (const [i, [action, type, id]] of cases.entries()) {
      await writeAudit(db, SYSTEM_ACTOR, action, { type, id }, {}, { at: new Date(Date.UTC(2026, 11, 28, 12, 0, i)) });
    }
    await writeAudit(db, OWNER, "settings.update", { type: "settings", id: "tracking" }, {}, { at: new Date(Date.UTC(2026, 11, 28, 13)) });
    // Найновіші — вгорі.
    expect(await rows()).toEqual(["settings.update", ...cases.map(([, , , expected]) => expected).reverse()]);
  });
});
