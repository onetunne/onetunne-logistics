/**
 * Етап 6, крок S5 (пакет P2), R4-14: ручне зіставлення рядка рахунку (`matchInvoiceLine`) бере FINO замовлення ДО
 * запису зовнішнього номера (docs/stage6-design.md §17.8 / F10). Раніше вставка (замовлення, номер) у
 * `order_external_waybills` йшла до FINO: паралельна фінансова синхронізація Shopify, що тримає FINO і вставляє той самий
 * номер, взаємоблокувалася з ним (PostgreSQL 40P01). Лише справжній PostgreSQL (TEST_DATABASE_URL). Дані вигадані.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { carrierInvoiceLines, orderExternalWaybills } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { lockFinanceOrders } from "~/modules/finance/core/locks.server";
import { recordExternalWaybills } from "~/modules/finance/core/waybills.server";
import { matchInvoiceLine } from "~/modules/finance-import/invoices.server";
import { G9_RATES } from "../reference/golden/rates";
import type { RefCarrierDocument } from "../reference/model";
import type { TestEnv } from "../../helpers";
import { createShipOrder, ctxAt, importDocument, insertRefRates, openImportEnv } from "./helpers";

const AT = "2026-11-11T09:00:00Z";
const NUMBER = "20450000009701";

describe.skipIf(!process.env.TEST_DATABASE_URL)("PostgreSQL R4-14: matchInvoiceLine takes FINO before writing the external waybill", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await openImportEnv();
    await insertRefRates(env.handle.db, G9_RATES);
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("a finance sync holding FINO(O) and inserting (O, number) does not deadlock with a manual match of that number to O", async () => {
    const db = env.handle.db;
    // Замовлення без відправлення з цим номером; рядок рахунку з номером — незіставлений.
    const o = await createShipOrder(db, { placedAt: "2026-10-05T07:00:00Z", handedOverAt: null, status: "delivered" });
    const d: RefCarrierDocument = {
      id: "S5-L1",
      carrier: "nova_post",
      accountRef: "",
      invoiceNumber: "S5-L1",
      kind: "invoice",
      sha256: "",
      invoiceDate: "2026-10-31",
      total: null,
      importedAt: AT,
      rows: [{ rowNumber: 2, number: NUMBER, service: "Доставка", amount: "300.00", currency: "UAH", chargeDate: "2026-10-06" }],
    };
    const r = await importDocument(ctxAt(env, AT), { doc: d });
    if (r.save.status !== "saved") throw new Error("not saved");
    const [line] = await db.select().from(carrierInvoiceLines).where(eq(carrierInvoiceLines.invoiceId, r.save.invoiceId));
    expect(line!.matchStatus).toBe("unmatched");

    // T2 — «фінансова синхронізація»: FINO(O) → (пауза) → вставка (O, номер), як writeOrderFinanceFacts.
    let locked!: () => void;
    const lockedP = new Promise<void>((res) => (locked = res));
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const t2 = db.transaction(async (tx) => {
      await lockFinanceOrders(tx, [o.orderId]);
      locked();
      await gate;
      await recordExternalWaybills(tx, SYSTEM_ACTOR, { orderId: o.orderId, source: "shopify_fulfillment", numbers: [{ number: NUMBER, carrierCode: "nova_post" }] });
    });
    await lockedP;
    // T1 — ручне зіставлення того самого номера з O (до виправлення: вставка номера, потім очікування FINO).
    const t1 = matchInvoiceLine(ctxAt(env, AT), { lineId: line!.id, order: o.orderNumber, expectedMatchVersion: line!.matchVersion });
    await new Promise((res) => setTimeout(res, 800));
    release();
    const runs = await Promise.allSettled([t1, t2]);
    for (const x of runs) expect(x.status, x.status === "rejected" ? String((x as PromiseRejectedResult).reason) : "").toBe("fulfilled");

    const ext = await db.select().from(orderExternalWaybills).where(and(eq(orderExternalWaybills.orderId, o.orderId), eq(orderExternalWaybills.numberNorm, NUMBER)));
    expect(ext).toHaveLength(1);
    const [after] = await db.select().from(carrierInvoiceLines).where(eq(carrierInvoiceLines.id, line!.id));
    expect(after).toMatchObject({ matchStatus: "manual", orderId: o.orderId, externalWaybillId: ext[0]!.id });
  }, 60_000);
});
