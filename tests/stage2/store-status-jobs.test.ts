/** Бейдж «Синхронізація…» на сторінці магазину: регулярні ланцюжки й відкладені повтори не рахуються. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "~/db/schema";
import { openTestDatabase } from "../helpers";
import type { DatabaseHandle } from "~/db/client.server";
import { storeStatus } from "~/modules/shopify-sync/store-binding.server";
import { JOB } from "~/modules/shopify-sync/jobs";

let handle: DatabaseHandle;
beforeAll(async () => {
  handle = await openTestDatabase();
});
afterAll(async () => {
  await handle.close();
});

describe("storeStatus.jobs", () => {
  it("counts only work that waits right now", async () => {
    const future = new Date(Date.now() + 3_600_000);
    await handle.db.insert(schema.jobs).values([
      { type: JOB.trackingPoll, payload: {}, status: "queued", runAt: future }, // ланцюжок
      { type: JOB.scheduledCatalogSync, payload: {}, status: "queued" }, // ланцюжок, вже настав
      { type: "shopify.sync_order", payload: {}, status: "queued", runAt: future }, // відкладений повтор
      { type: "shopify.sync_order", payload: {}, status: "queued" }, // чекає зараз
      { type: "shopify.sync_order", payload: {}, status: "running" },
    ]);
    const { jobs } = await storeStatus(handle.db, null);
    expect(jobs).toEqual({ queued: 1, running: 1, dead: 0 });
  });
});
