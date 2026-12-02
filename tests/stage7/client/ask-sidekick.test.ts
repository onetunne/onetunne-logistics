/**
 * Етап 7 (S7-4): кнопка «Запитати Sidekick» (app/components/ask-sidekick.tsx) — docs/stage7-design.md §0 п. 1, §3.
 * Хуки React виконуються середовищем tests/stage7/client/hook-runtime.ts (без DOM); window.shopify — імітація.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { elements, mount, textOf } from "./hook-runtime";

const m = vi.hoisted(() => ({
  pathname: "/app/orders",
  mode: "production" as "production" | "demo",
  role: "owner" as "owner" | "staff",
  locale: "uk" as "uk" | "en",
  matches: [] as Array<{ id: string; data?: unknown; loaderData?: unknown }>,
}));

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  const { hooks } = await import("./hook-runtime");
  return { ...real, ...hooks, default: { ...real, ...hooks } };
});

vi.mock("react-router", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-router")>();
  return {
    ...real,
    useLocation: () => ({ pathname: m.pathname, search: "", hash: "", state: null, key: "k" }),
    useMatches: () => m.matches,
    useRouteLoaderData: (id: string) => {
      if (id === "root") return { locale: m.locale };
      const layout = m.mode === "production" ? "routes/app-layout" : "routes/demo-layout";
      if (id !== layout) return undefined;
      return {
        mode: m.mode,
        basePath: m.mode === "production" ? "/app" : "/demo",
        actor: { id: "a", displayName: "A", role: m.role, permissions: ["orders.view"] },
        nav: [],
        automation: { mode: "semi", globalPause: false },
        openProblems: 0,
        demo: null,
      };
    },
  };
});

const { AskSidekick, AskSidekickPanel, SIDEKICK_ORDER_NUMBER_RE, SIDEKICK_SECTIONS, buildSidekickPrompt, safeOrderNumber, sidekickQuestions, sidekickSectionFor } =
  await import("~/components/ask-sidekick");
const sidekickMessages = (await import("~/i18n/messages/sidekick")).default;
const { SIDEKICK_LIMITS } = await import("~/modules/commands/limits");

/** Вигадані персональні дані — не мають потрапити в жодне питання. */
const FAKE_PII = ["Олена Вигадана", "Testperson Fictional", "+380 50 000 0000", "380500000000", "fake.person@example.test", "вул. Вигадана, 1", "Musterstraße 12"];
const URL_RE = /(https?:|\/\/|www\.|app:|gid:|\.com|\.ua\b|\/app\/|\/demo\/)/i;

function stubShopify(sidekick: unknown) {
  vi.stubGlobal("window", { shopify: sidekick === undefined ? {} : { ready: Promise.resolve(), sidekick } });
}

beforeEach(() => {
  m.pathname = "/app/orders";
  m.mode = "production";
  m.role = "owner";
  m.locale = "uk";
  m.matches = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** AskSidekick повертає <AskSidekickPanel …/> — розгортаємо цей (чистий, без хуків) компонент одним викликом. */
function expand(tree: unknown): unknown {
  const el = tree as { type?: unknown; props?: Record<string, unknown> } | null;
  return el && el.type === AskSidekickPanel ? (AskSidekickPanel as (p: unknown) => unknown)(el.props) : tree;
}
const questionButtons = (tree: unknown) => elements(expand(tree)).filter((e) => typeof e.props["data-sidekick-question"] === "string");
const shownText = (tree: unknown) => textOf(expand(tree));

describe("visibility", () => {
  it("hidden when window.shopify is undefined", async () => {
    vi.stubGlobal("window", {});
    const r = mount(AskSidekick);
    await r.flush();
    expect(r.result).toBeNull();
  });

  it("hidden when shopify.sidekick is undefined", async () => {
    stubShopify(undefined);
    const r = mount(AskSidekick);
    await r.flush();
    expect(r.result).toBeNull();
  });

  it("hidden when isEnabled() resolves false or rejects", async () => {
    for (const isEnabled of [vi.fn(async () => false), vi.fn(async () => Promise.reject(new Error("unavailable")))]) {
      const launch = vi.fn();
      stubShopify({ isEnabled, launch });
      const r = mount(AskSidekick);
      await r.flush();
      expect(isEnabled).toHaveBeenCalledTimes(1);
      expect(r.result).toBeNull();
      expect(launch).not.toHaveBeenCalled();
    }
  });

  it("never in /demo: isEnabled is not even called", async () => {
    m.mode = "demo";
    m.pathname = "/demo/orders";
    const isEnabled = vi.fn(async () => true);
    stubShopify({ isEnabled, launch: vi.fn() });
    const r = mount(AskSidekick);
    await r.flush();
    expect(r.result).toBeNull();
    expect(isEnabled).not.toHaveBeenCalled();
  });

  it("first render (= server HTML) is empty; shown only after isEnabled() === true; launch never on load", async () => {
    const launch = vi.fn(async () => ({ id: "c" }));
    stubShopify({ isEnabled: async () => true, launch });
    const r = mount(AskSidekick);
    expect(r.result).toBeNull();
    await r.flush();
    expect(r.result).not.toBeNull();
    expect(questionButtons(r.result).length).toBe(2);
    expect(shownText(r.result)).toContain(sidekickMessages.uk["sidekick.ask.button"]);
    expect(launch).not.toHaveBeenCalled();
  });
});

describe("launch on click", () => {
  async function shown(launch: (...a: unknown[]) => Promise<unknown>) {
    stubShopify({ isEnabled: async () => true, launch });
    const r = mount(AskSidekick);
    await r.flush();
    return r;
  }

  it("click → launch exactly once with the fixed question (≤ 5 500, no URL, no PII) → «sent»", async () => {
    const launch = vi.fn(async () => ({ id: "c" }));
    const r = await shown(launch);
    const [first] = questionButtons(r.result);
    (first!.props.onClick as () => void)();
    await r.flush();
    expect(launch).toHaveBeenCalledTimes(1);
    const arg = (launch.mock.calls[0] as unknown[])[0] as { message: string };
    expect(Object.keys(arg)).toEqual(["message"]);
    expect(arg.message).toBe(sidekickMessages.uk["sidekick.q.orders.1"]);
    expect(arg.message.length).toBeLessThanOrEqual(SIDEKICK_LIMITS.launchMessageMaxChars);
    expect(arg.message).not.toMatch(URL_RE);
    for (const pii of FAKE_PII) expect(arg.message).not.toContain(pii);
    expect(shownText(r.result)).toContain(sidekickMessages.uk["sidekick.ask.sent"]);
  });

  it("a second click while the first launch is pending does not launch again", async () => {
    let finish: () => void = () => {};
    const launch = vi.fn(
      () =>
        new Promise<{ id: string }>((resolve) => {
          finish = () => resolve({ id: "c" });
        }),
    );
    const r = await shown(launch);
    const [first, second] = questionButtons(r.result);
    (first!.props.onClick as () => void)();
    (second!.props.onClick as () => void)();
    await r.flush();
    expect(questionButtons(r.result).every((b) => b.props.disabled === true)).toBe(true);
    expect(launch).toHaveBeenCalledTimes(1);
    finish();
    await r.flush();
    expect(questionButtons(r.result).every((b) => b.props.disabled === false)).toBe(true);
  });

  it("`sidekick.launch:` rejection is shown to the person (with Shopify's reason)", async () => {
    const launch = vi.fn(async () => {
      throw new Error("sidekick.launch: blocked by policy");
    });
    const r = await shown(launch);
    (questionButtons(r.result)[0]!.props.onClick as () => void)();
    await r.flush();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(shownText(r.result)).toContain(sidekickMessages.uk["sidekick.ask.refused"]!.replace("{reason}", "blocked by policy"));
  });

  it("any other error is shown as «may have been sent» and is NOT retried", async () => {
    const launch = vi.fn(async () => {
      throw new Error("network");
    });
    const r = await shown(launch);
    (questionButtons(r.result)[0]!.props.onClick as () => void)();
    await r.flush();
    await new Promise((res) => setTimeout(res, 20));
    await r.flush();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(shownText(r.result)).toContain(sidekickMessages.uk["sidekick.ask.uncertain"]);
  });

  it("order card: the question names the order number taken from the route data (validated)", async () => {
    m.pathname = "/app/orders/0f8fad5b-d9cb-469f-a165-70867728950e";
    m.matches = [{ id: "app-order", data: { order: { orderNumber: "#1850", customerName: "Олена Вигадана" } } }];
    const launch = vi.fn(async () => ({ id: "c" }));
    const r = await shown(launch);
    (questionButtons(r.result)[0]!.props.onClick as () => void)();
    await r.flush();
    const message = ((launch.mock.calls[0] as unknown[])[0] as { message: string }).message;
    expect(message).toBe(sidekickMessages.uk["sidekick.q.order.1"]!.replace("{number}", "#1850"));
    expect(message).not.toContain("Олена");
  });

  it("an order «number» that looks like PII is never used (falls back to the list questions)", async () => {
    m.pathname = "/app/orders/0f8fad5b-d9cb-469f-a165-70867728950e";
    m.matches = [{ id: "app-order", data: { order: { orderNumber: "+380 50 000 0000" } } }];
    const launch = vi.fn(async () => ({ id: "c" }));
    const r = await shown(launch);
    (questionButtons(r.result)[0]!.props.onClick as () => void)();
    await r.flush();
    expect(((launch.mock.calls[0] as unknown[])[0] as { message: string }).message).toBe(sidekickMessages.uk["sidekick.q.orders.1"]);
  });
});

describe("prompt builder (pure)", () => {
  it("every section × locale × (with/without order number): 2 fixed questions, ≤ 5 500 chars, no URL, no PII, no template leftovers", () => {
    for (const locale of ["uk", "en"] as const) {
      for (const section of SIDEKICK_SECTIONS) {
        for (const number of [undefined, "#1850", ...FAKE_PII]) {
          const qs = sidekickQuestions(locale, section, number);
          expect(qs.length, `${locale}/${section}`).toBe(2);
          for (const q of qs) {
            expect(q.key).toMatch(/^sidekick\.q\.[a-z]+\.[12]$/);
            expect(q.text.length).toBeGreaterThan(10);
            expect(q.text.length).toBeLessThanOrEqual(SIDEKICK_LIMITS.launchMessageMaxChars);
            expect(q.text).not.toMatch(URL_RE);
            expect(q.text).not.toMatch(/[{}]/);
            for (const pii of FAKE_PII) expect(q.text).not.toContain(pii);
            expect(q.text).toContain("ONE TUNNE");
          }
        }
      }
    }
  });

  it("questions are questions, never commands to change data (Launch API refuses «acting on orders», bulk edits)", () => {
    for (const locale of ["uk", "en"] as const) {
      for (const [key, text] of Object.entries(sidekickMessages[locale])) {
        if (!key.startsWith("sidekick.q.")) continue;
        expect(text.trim().endsWith("?"), key).toBe(true);
        expect(text).not.toMatch(/\b(create|cancel|delete|reissue|update|change|створи|скасуй|видали|переоформ[иі]|зміни)\b/i);
      }
    }
  });

  it("the order number is accepted only in shop format", () => {
    for (const ok of ["#1850", "1850", "OT-1850", "#1850-B", "#1850A"]) expect(safeOrderNumber(ok), ok).toBe(ok);
    for (const bad of [...FAKE_PII, "", " ", "#", "1850 1851", "a@b", "<script>", "#123456789", 1850, null]) expect(safeOrderNumber(bad), String(bad)).toBeNull();
    expect(SIDEKICK_ORDER_NUMBER_RE.test("380500000000")).toBe(false);
    expect(buildSidekickPrompt("en", "order", 0, "#1850")).toBe(sidekickMessages.en["sidekick.q.order.1"]!.replace("{number}", "#1850"));
    expect(buildSidekickPrompt("en", "order", 0, "Testperson Fictional")).toBe(sidekickMessages.en["sidekick.q.orders.1"]);
    expect(buildSidekickPrompt("en", "orders", 5)).toBeNull();
  });

  it("section from the path; finance questions only for the owner", () => {
    const owner = { role: "owner" as const };
    const staff = { role: "staff" as const };
    expect(sidekickSectionFor("/app", owner)).toBe("dashboard");
    expect(sidekickSectionFor("/app/orders", owner)).toBe("orders");
    expect(sidekickSectionFor("/app/orders/abc", { ...owner, orderNumber: "#1850" })).toBe("order");
    expect(sidekickSectionFor("/app/orders/abc", { ...owner, orderNumber: "Олена" })).toBe("orders");
    expect(sidekickSectionFor("/app/sidekick/shipment/abc", { ...staff, orderNumber: "#1850" })).toBe("order");
    expect(sidekickSectionFor("/app/problems", staff)).toBe("problems");
    expect(sidekickSectionFor("/app/waybills", staff)).toBe("waybills");
    expect(sidekickSectionFor("/app/picking/print", staff)).toBe("picking");
    expect(sidekickSectionFor("/app/warehouse/items/x", staff)).toBe("warehouse");
    expect(sidekickSectionFor("/app/production/new", staff)).toBe("production");
    expect(sidekickSectionFor("/app/bulk/waybills.create", staff)).toBe("bulk");
    expect(sidekickSectionFor("/app/finance/pnl", owner)).toBe("finance");
    expect(sidekickSectionFor("/app/analytics", owner)).toBe("finance");
    expect(sidekickSectionFor("/app/finance", staff)).toBe("general");
    expect(sidekickSectionFor("/app/settings", owner)).toBe("general");
  });
});
