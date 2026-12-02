/**
 * Етап 7 (інтеграція I-A, запит S7-5 №2): `?intent=` сторінки /bulk/:kind (app/modules/bulk-operations/intent-param.ts).
 * Shopify додає на першому завантаженні `?intent=<URL-encoded JSON { action, type, value, data }>` (build-app-actions.md,
 * «Read the incoming intent»; Intents API, розділ request). Поля фільтра з `mapTo: "query_param"` приходять окремими
 * параметрами запиту — з JSON їх не читаємо. Будь-що невідоме / завелике / зламане → намір ігнорується.
 */
import { describe, expect, it } from "vitest";
import { INTENT_PARAM_MAX_CHARS, intentFromParam } from "~/modules/bulk-operations/intent-param";

/** Як браузер отримує параметр: URLSearchParams декодує значення (тест — через справжній URL). */
function param(json: unknown): string | null {
  const url = new URL(`http://localhost/app/bulk/documents.print?intent=${encodeURIComponent(typeof json === "string" ? json : JSON.stringify(json))}`);
  return url.searchParams.get("intent");
}

describe("intentFromParam", () => {
  it("Shopify JSON payload → catalog intent of THIS page by type + action (value, data and extra fields ignored)", () => {
    expect(intentFromParam(param({ action: "create", type: "application/invoice", value: null, data: { foo: 1 } }), "documents.print")?.id).toBe("invoice_create");
    expect(intentFromParam(param({ action: "create", type: "application/packing-slip" }), "documents.print")?.id).toBe("packing_slip_create");
    expect(
      intentFromParam(param({ action: "create", type: "application/shipment", data: { status: ["paid"] }, internalField: { x: 1 } }), "waybills.create")?.id,
    ).toBe("shipment_create");
  });

  it("an intent whose catalog page is another page is ignored (shipment create on the print page, invoice on waybills)", () => {
    expect(intentFromParam(param({ action: "create", type: "application/shipment" }), "documents.print")).toBeNull();
    expect(intentFromParam(param({ action: "create", type: "application/invoice" }), "waybills.create")).toBeNull();
    expect(intentFromParam("shipment_create", "documents.print")).toBeNull();
    expect(intentFromParam("invoice_create", "waybills.create")).toBeNull();
  });

  it("the short id form keeps working (E2E and in-app links)", () => {
    expect(intentFromParam("invoice_create", "documents.print")?.type).toBe("application/invoice");
    expect(intentFromParam("packing_slip_create", "documents.print")?.type).toBe("application/packing-slip");
  });

  it("unknown type/action, wrong field types, broken JSON, non-objects, too long → null (never throws)", () => {
    const cases: Array<string | null> = [
      null,
      "",
      "   ",
      "bogus",
      "INVOICE_CREATE",
      param({ action: "edit", type: "application/invoice" }),
      param({ action: "create", type: "shopify/Product" }),
      param({ action: 1, type: "application/invoice" }),
      param({ type: "application/invoice" }),
      param({ action: "create" }),
      param([{ action: "create", type: "application/invoice" }]),
      param("null"),
      param('"invoice_create"'),
      param("{not json"),
      param('{"action":"create","type":"application/invoice"'),
      param({ action: "create", type: "application/invoice", pad: "x".repeat(INTENT_PARAM_MAX_CHARS) }),
      param({ action: "create".repeat(10), type: "application/invoice" }),
      param({ __proto__: { action: "create", type: "application/invoice" } }),
    ];
    for (const raw of cases) expect(intentFromParam(raw, "documents.print"), String(raw).slice(0, 60)).toBeNull();
  });

  it("the size limit applies to the decoded value; a payload just under it is accepted", () => {
    const base = { action: "create", type: "application/invoice", data: { note: "" } };
    const room = INTENT_PARAM_MAX_CHARS - JSON.stringify(base).length;
    const fits = param({ ...base, data: { note: "y".repeat(room) } });
    expect(fits!.length).toBe(INTENT_PARAM_MAX_CHARS);
    expect(intentFromParam(fits, "documents.print")?.id).toBe("invoice_create");
    expect(intentFromParam(param({ ...base, data: { note: "y".repeat(room + 1) } }), "documents.print")).toBeNull();
  });
});
