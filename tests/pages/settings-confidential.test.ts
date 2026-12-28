import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { settings, settingsHistory } from "~/db/schema";
import { makeActor, type Actor } from "~/domain/permissions";
import { createCarrierRegistry } from "~/integrations/carriers/registry";
import type { CarrierAdapter, CarrierCapabilities } from "~/integrations/carriers/types";
import { DemoShopifyGateway } from "~/integrations/shopify/types";
import { REVIEW_STATE_FORMAT, type SavedWaybillReview } from "~/modules/carrier-review/review-state.server";
import { writeAppState } from "~/modules/settings/app-state.server";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import type { RequestContext } from "~/server/types";
import { goodOutcome } from "../carriers/nova-post-review-fixture";
import { OWNER, openTestDatabase } from "../helpers";

/**
 * Комерційні умови в «Налаштуваннях» — лише власнику: працівник із settings.view (зберігати не може) отримує від сервера
 * розділи без номера договору Nova Post (і в підтвердженні тарифів) та без розрахунку доставки в Checkout (націнка,
 * округлення, курси). Перевіряється вміст відповіді loader — те, що потрапляє в браузер. Дані вигадані.
 */
const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const CONTRACT = "TESTCONTRACT-42";
const MARKUP_FIXED = "37.77";

const CAPS: CarrierCapabilities = {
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
};
const fakeNovaPost: CarrierAdapter = {
  code: "nova_post",
  displayName: "Nova Post",
  mode: "live",
  capabilities: CAPS,
  createShipment: async () => {
    throw new Error("must not be called");
  },
  findShipmentByReference: async () => ({ found: false, authoritative: false }),
  cancelShipment: async () => ({ cancelled: false }),
};

const MANAGER = makeActor({ id: "test-manager", displayName: "Manager", role: "staff", overrides: { grant: ["settings.view"] } });
const STAFF = makeActor({ id: "test-staff", displayName: "Staff", role: "staff" });

let page: typeof import("~/pages/settings");
let handle: DatabaseHandle;

beforeAll(async () => {
  handle = await openTestDatabase();
  page = await import("~/pages/settings");
});

afterAll(async () => {
  await handle.close();
});

beforeEach(async () => {
  await handle.db.delete(settingsHistory);
  await handle.db.delete(settings);
});

function setActor(actor: Actor) {
  m.ctx = {
    mode: "demo",
    basePath: "/demo",
    locale: "uk",
    db: handle.db,
    actor,
    carriers: createCarrierRegistry([fakeNovaPost], "nova_post"),
    shopify: new DemoShopifyGateway(),
    now: () => new Date(),
  };
}

async function load(actor: Actor, tab = "carriers") {
  setActor(actor);
  return page.loader({ request: new Request(`http://localhost/demo/settings?tab=${tab}`), params: {}, context: {} } as never);
}

/** Договір, тариф і (не)дійсне підтвердження тарифів; націнка Checkout. */
async function seed(confirmationContract: string) {
  const { versions, values } = await loadSettings(handle.db);
  const np = await updateSetting(
    handle.db,
    OWNER,
    "novaPost",
    {
      payerType: "ThirdPerson",
      payerContractNumber: CONTRACT,
      deliveryType: "standard",
      tariffCurrency: "UAH",
      tariffConfirmation: {
        confirmedAt: "2026-12-01T10:00:00.000Z",
        confirmedBy: OWNER.id,
        tariffCurrency: "UAH",
        payerContractNumber: confirmationContract,
        deliveryType: "standard",
      },
    },
    versions.novaPost,
  );
  expect(np.ok).toBe(true);
  const cr = await updateSetting(
    handle.db,
    OWNER,
    "checkoutRates",
    { ...values.checkoutRates, markupPercent: 12.5, markupFixed: MARKUP_FIXED },
    versions.checkoutRates,
  );
  expect(cr.ok).toBe(true);
}

describe("confidential settings are sent to the owner only", () => {
  it("owner gets the contract number and the Checkout pricing", async () => {
    await seed(CONTRACT);
    const data = await load(OWNER);
    expect(data.novaPost?.value.payerContractNumber).toBe(CONTRACT);
    expect(data.novaPost?.value.tariffConfirmation?.payerContractNumber).toBe(CONTRACT);
    expect(data.novaPost?.contractHidden).toBe(false);
    expect(data.novaPost?.tariffConfirmed).toBe(true);
    expect(data.checkoutRates?.value.markupFixed).toBe(MARKUP_FIXED);
  });

  it("a staff member with settings.view never receives them (whole loader response)", async () => {
    await seed(CONTRACT);
    for (const tab of ["carriers", "all", "sender"]) {
      const data = await load(MANAGER, tab);
      const json = JSON.stringify(data);
      expect(json).not.toContain(CONTRACT);
      expect(json).not.toContain(MARKUP_FIXED);
      expect(json).not.toContain("12.5");
      expect(data.checkoutRates).toBeNull();
      expect(data.novaPost?.contractHidden).toBe(true);
      expect(data.novaPost?.value.payerContractNumber).toBe("");
      // Решта розділу Nova Post лишається видимою.
      expect(data.novaPost?.value.payerType).toBe("ThirdPerson");
      expect(data.novaPost?.value.deliveryType).toBe("standard");
      // Стан підтвердження — з повних значень на сервері.
      expect(data.novaPost?.tariffConfirmed).toBe(true);
    }
  });

  it("the confirmation state is not faked by the masking (different contract → not confirmed for both roles)", async () => {
    await seed("OTHER-CONTRACT-9");
    expect((await load(OWNER)).novaPost?.tariffConfirmed).toBe(false);
    const staffView = await load(MANAGER);
    expect(staffView.novaPost?.tariffConfirmed).toBe(false);
    expect(JSON.stringify(staffView)).not.toContain("OTHER-CONTRACT-9");
  });

  it("a staff member without settings.view gets 403", async () => {
    await expect(load(STAFF)).rejects.toMatchObject({ status: 403 });
  });

  it("saving Nova Post or Checkout settings stays owner-only", async () => {
    await seed(CONTRACT);
    setActor(MANAGER);
    for (const intent of ["saveNovaPost", "saveCheckoutRates"]) {
      const body = new FormData();
      body.set("intent", intent);
      body.set("expectedVersion", "1");
      body.set("payerContractNumber", "");
      const request = new Request("http://localhost/demo/settings?tab=carriers", { method: "POST", body });
      const outcome = await page.action({ request, params: {}, context: {} } as never).then(
        (r) => ({ ok: true as const, r }),
        (e: unknown) => ({ ok: false as const, e }),
      );
      if (outcome.ok) expect((outcome.r as { ok?: boolean }).ok).not.toBe(true);
    }
    const { values } = await loadSettings(handle.db);
    expect(values.novaPost.payerContractNumber).toBe(CONTRACT);
    expect(values.checkoutRates.markupFixed).toBe(MARKUP_FIXED);
  });

  it("the Nova Post waybill review is owner-only; in the demo it makes no requests", async () => {
    await seed(CONTRACT);
    const post = async (actor: Actor, intent: string, extra: Record<string, string> = {}) => {
      setActor(actor);
      const body = new FormData();
      body.set("intent", intent);
      for (const [k, v] of Object.entries(extra)) body.set(k, v);
      const request = new Request("http://localhost/demo/settings?tab=carriers", { method: "POST", body });
      return page.action({ request, params: {}, context: {} } as never).then(
        (r) => ({ ok: true as const, r: r as { ok?: boolean; error?: string; waybillReview?: unknown } }),
        (e: unknown) => ({ ok: false as const, e }),
      );
    };
    for (const [intent, extra] of [["reviewNovaPost", {}], ["applyNovaPostReview", { plan: "[]" }]] as const) {
      const outcome = await post(MANAGER, intent, extra);
      if (outcome.ok) expect(outcome.r.ok).not.toBe(true);
    }
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const owner = await post(OWNER, "reviewNovaPost");
      expect(owner.ok && owner.r).toMatchObject({ ok: false, error: "npReview.notConfigured", waybillReview: { ok: false, reason: "not_configured" } });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
    // Loader власника — блок звірки є у вкладці перевізників (рендер блоку — tests/carriers/nova-post-review-render).
    expect((await load(OWNER)).novaPost).not.toBeNull();
  });

  it("the saved waybill review comes with the page: to the owner without any action, to nobody else", async () => {
    await seed(CONTRACT);
    expect((await load(OWNER)).novaPostReview).toBeNull();
    // Назва відправника й невдала остання спроба — частина збереженого результату.
    const last = goodOutcome();
    last.review.legalSender = { name: "ФОП Кабінет Тест", waybills: 80 };
    const saved: SavedWaybillReview = { last, failure: { at: "2026-12-28T15:30:00.000Z", status: 503, error: "unavailable: Nova Post service unavailable" } };
    await writeAppState(handle.db, { key: "state.nova_post_review", format: REVIEW_STATE_FORMAT, shop: null }, saved, { now: new Date(), actorId: OWNER.id });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      expect((await load(OWNER)).novaPostReview).toEqual(saved);
      for (const tab of ["carriers", "all", "sender"]) {
        const data = await load(MANAGER, tab);
        expect(data.novaPostReview, tab).toBeNull();
        expect(JSON.stringify(data), tab).not.toContain("ФОП Кабінет Тест");
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
