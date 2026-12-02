/**
 * Етап 6, крок S5c (K3, R9-40; §8.5 docs/stage6-minor-findings.md): типові суми у формі «Фінанси → Налаштування»
 * показано з десятковим роздільником мови — українською «610,00», англійською «610.00» (поля «Мінімальна сума
 * розбіжності», «Збиткова доставка: від суми», суми таблиці прогнозу доставки за країнами). Розбір форми приймає обидва
 * роздільники, тож ПОВНИЙ КРУГ: SSR сторінки → поля форми рівно так, як їх надіслав би браузер (усі input/select форми,
 * позначені прапорці, без вимкнених) → action → «Без змін», версія налаштувань та сама, значення ті самі (uk і en).
 * Зміна в українському форматі («80,10») зберігається як 80.10. Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { amountInputValue } from "~/modules/finance-reports/settings-form";
import { getFinanceSettings, saveFinanceSettings } from "~/modules/finance/core/settings.server";
import type { RequestContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";
import { renderPage, type PageModuleLike } from "../analytics/render";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const URL_ = "http://localhost/demo/finance/settings";
type ActionData = { ok: boolean; tone?: string; message?: string; error?: string; fieldErrors?: Record<string, string> };
type SettingsPage = PageModuleLike & { action: (a: never) => Promise<ActionData> };

let env: TestEnv;
let page: SettingsPage;

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  page = (await import("~/pages/finance-settings")) as unknown as SettingsPage;
  const r = await saveFinanceSettings(
    env.ctx(OWNER),
    {
      shippingVariance: { percent: 15, minAmount: "610.00", currency: "UAH", weightPercent: 10, weightMinGrams: 100, lossMinAmount: "75.50" },
      shippingForecast: {
        historyDays: 90,
        minSamples: 5,
        byCountry: [
          { country: "DE", amount: "250.00", currency: "EUR" },
          { country: "PL", amount: "1180.05", currency: "UAH" },
        ],
      },
    },
    { reason: "S5c K3" },
  );
  expect(r.ok).toBe(true);
}, 120_000);
afterAll(async () => {
  await env?.close();
});

function use(locale: "uk" | "en") {
  m.ctx = { ...env.ctx(OWNER), basePath: "/demo", locale };
}

const decode = (v: string) => v.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const attr = (tag: string, name: string): string | null => {
  const hit = new RegExp(`\\s${name.replace(/\./g, "\\.")}="([^"]*)"`).exec(tag);
  return hit ? decode(hit[1]!) : null;
};
const flag = (tag: string, name: string) => new RegExp(`\\s${name}=""`).test(tag);

/** Поля форми з SSR-розмітки, як їх надсилає браузер (успішні елементи керування, у порядку документа). */
function submittedFields(html: string, testId: string): Array<[string, string]> {
  const start = html.indexOf(`data-testid="${testId}"`);
  expect(start, testId).toBeGreaterThan(0);
  const form = html.slice(html.lastIndexOf("<form", start), html.indexOf("</form>", start));
  const out: Array<[string, string]> = [];
  for (const el of form.matchAll(/<input\b[^>]*>|<select\b[^>]*>[\s\S]*?<\/select>|<textarea\b[^>]*>[\s\S]*?<\/textarea>/g)) {
    const whole = el[0];
    const open = /^<[a-z]+\b[^>]*>/.exec(whole)![0];
    const name = attr(open, "name");
    if (!name || flag(open, "disabled")) continue;
    if (open.startsWith("<select")) {
      const options = [...whole.matchAll(/<option\b([^>]*)>/g)].map((o) => o[1]!);
      const chosen = options.find((o) => flag(o, "selected")) ?? options[0];
      if (chosen !== undefined) out.push([name, attr(chosen, "value") ?? ""]);
    } else if (open.startsWith("<textarea")) {
      out.push([name, decode(/^<textarea\b[^>]*>([\s\S]*?)<\/textarea>$/.exec(whole)?.[1] ?? "")]);
    } else {
      const type = attr(open, "type") ?? "text";
      if (type === "submit" || type === "button" || type === "file") continue;
      if (type === "checkbox" || type === "radio") {
        if (flag(open, "checked")) out.push([name, attr(open, "value") ?? "on"]);
      } else out.push([name, attr(open, "value") ?? ""]);
    }
  }
  return out;
}

const post = (fields: Array<[string, string]>) => {
  const body = new FormData();
  for (const [k, v] of fields) body.append(k, v);
  return { request: new Request(URL_, { method: "POST", body }), params: {}, context: {} } as never;
};
const valueOf = (fields: Array<[string, string]>, name: string) => fields.find(([k]) => k === name)?.[1];

describe("amountInputValue (pure)", () => {
  it("uk — decimal comma, en — decimal point; no grouping, no rounding; whole units unchanged", () => {
    expect(amountInputValue("610.00", "uk")).toBe("610,00");
    expect(amountInputValue("610.00", "en")).toBe("610.00");
    expect(amountInputValue("1180.05", "uk")).toBe("1180,05");
    expect(amountInputValue("1500", "uk")).toBe("1500");
    expect(amountInputValue("", "uk")).toBe("");
  });
});

describe("finance settings form: amounts in the locale's format, unchanged form round-trips", () => {
  const EXPECTED = {
    uk: { "shippingVariance.minAmount": "610,00", "shippingVariance.lossMinAmount": "75,50", "byCountry.0.amount": "250,00", "byCountry.1.amount": "1180,05", "byCountry.2.amount": "" },
    en: { "shippingVariance.minAmount": "610.00", "shippingVariance.lossMinAmount": "75.50", "byCountry.0.amount": "250.00", "byCountry.1.amount": "1180.05", "byCountry.2.amount": "" },
  } as const;

  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: amounts shown as ${EXPECTED[locale]["shippingVariance.minAmount"]}; submitting the rendered form unchanged keeps the version and the values`, async () => {
      use(locale);
      const before = await getFinanceSettings(env.ctx(OWNER));
      const r = await renderPage(page, URL_, { actor: OWNER, locale, path: "finance/settings" });
      expect(r.status).toBe(200);
      const fields = submittedFields(r.html, "finance-settings-form");
      for (const [name, value] of Object.entries(EXPECTED[locale])) expect(valueOf(fields, name), name).toBe(value);
      expect(valueOf(fields, "intent")).toBe("save");
      expect(valueOf(fields, "expectedVersion")).toBe(String(before.version));
      const res = await page.action(post(fields));
      expect(res).toMatchObject({ ok: true, tone: "info", message: "financeReports.settings.unchanged" });
      const after = await getFinanceSettings(env.ctx(OWNER));
      expect(after.version).toBe(before.version);
      expect(after.value).toEqual(before.value);
    });
  }

  it("uk: an edited amount in the Ukrainian format («80,10») is saved as 80.10 — a new version, other amounts unchanged", async () => {
    use("uk");
    const before = await getFinanceSettings(env.ctx(OWNER));
    const r = await renderPage(page, URL_, { actor: OWNER, locale: "uk", path: "finance/settings" });
    const fields = submittedFields(r.html, "finance-settings-form").map(([k, v]): [string, string] => [k, k === "shippingVariance.lossMinAmount" ? "80,10" : v]);
    const res = await page.action(post(fields));
    expect(res).toMatchObject({ ok: true, message: "financeReports.settings.saved" });
    const after = await getFinanceSettings(env.ctx(OWNER));
    expect(after.version).toBe(before.version + 1);
    expect(after.value.shippingVariance).toEqual({ ...before.value.shippingVariance, lossMinAmount: "80.10" });
    expect(after.value.shippingForecast).toEqual(before.value.shippingForecast);
  });
});
