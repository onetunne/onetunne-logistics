/**
 * Інвойс, надрукований ДО створення накладної: та сама умова поставки (хто платить мито), з якою накладну буде створено.
 * Без мережі: відповіді довідника Nova Post записано у збережений стан, перевізник запитів не робить. Дані вигадані.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { fxRates, orders } from "~/db/schema";
import { createCarrierRegistry } from "~/integrations/carriers";
import { NovaPostAdapter, NOVA_POST_CODE } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { todayKyiv } from "~/lib/periods";
import { writeAppState } from "~/modules/settings/app-state.server";
import { getSettings, loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { loadOrderInvoice } from "~/modules/shipments/documents.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, createTestEnv, type TestEnv } from "../helpers";

let env: TestEnv;
let novaPost: () => ServiceContext;
const network = vi.fn(async () => {
  throw new Error("no network in this test");
});

beforeAll(async () => {
  env = await createTestEnv();
  const db = env.handle.db;
  const adapter = new NovaPostAdapter({
    client: new NovaPostClient({ apiKey: "test-key-1234567890abcdef", baseUrl: "https://api.example.invalid/v.1.0", fetch: network as never }),
    settings: () => getSettings(db),
    allowShipmentCreation: false,
  });
  const carriers = createCarrierRegistry([adapter], NOVA_POST_CODE);
  novaPost = () => ({ ...env.ctx(OWNER), mode: "production", carriers });
  await setIncoterm("DDP");
  const today = todayKyiv(new Date());
  await db.insert(fxRates).values([
    { source: "nbu", currency: "EUR", effectiveDate: today, rate: "48", units: 1, ratePerUnit: "48" },
    { source: "nbu", currency: "GBP", effectiveDate: today, rate: "56", units: 1, ratePerUnit: "56" },
  ]);
  const at = new Date().toISOString();
  const countries = {
    DE: { status: "ok", active: true, min: null, max: "100000.00", at },
    AT: { status: "ok", active: true, min: null, max: "0.50", at },
    HU: { status: "ok", active: false, min: null, max: null, at },
  };
  await writeAppState(db, { key: "state.nova_post_customs_fees", format: 1, shop: null }, { endpoint: "ua", countries }, { now: new Date(), actorId: SYSTEM_ACTOR.id });
});
afterAll(() => env?.close());

async function setIncoterm(incoterm: "DDP" | "DAP") {
  const { values, versions } = await loadSettings(env.handle.db);
  expect((await updateSetting(env.handle.db, OWNER, "customs", { ...values.customs, incoterm }, versions.customs)).ok).toBe(true);
}
/** Умова поставки в інвойсі замовлення без накладної для заданої країни. */
async function printed(country: string, ctx: ServiceContext): Promise<string> {
  const id = await env.orderId("#1005");
  await env.handle.db.update(orders).set({ shipCountryCode: country }).where(eq(orders.id, id));
  return (await loadOrderInvoice(ctx, id)).incoterm;
}

describe("the invoice printed before the waybill", () => {
  it("has the terms of the future waybill: DDP only where the sender may pay the duty", async () => {
    expect(await printed("DE", novaPost())).toBe("DDP");
    expect(await printed("HU", novaPost())).toBe("DAP"); // платити може лише одержувач
    expect(await printed("AT", novaPost())).toBe("DAP"); // вартість вища за межу країни
    expect(await printed("CA", novaPost())).toBe("DDP"); // довідник країни не знає — діє налаштування
    expect(network).not.toHaveBeenCalled();
  });

  it("another carrier and the owner's DAP keep the setting", async () => {
    expect(await printed("HU", env.ctx(OWNER))).toBe("DDP");
    await setIncoterm("DAP");
    expect(await printed("DE", novaPost())).toBe("DAP");
    expect(network).not.toHaveBeenCalled();
  });
});
