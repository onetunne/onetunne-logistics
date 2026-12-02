/**
 * Етап 7 (S7-1): спільне для тестів командного шару — актори матриці дозволів, типові входи кожного інструмента даних,
 * засів вигаданих покупців (для сканування персональних даних і найгіршого розміру відповіді).
 * Усі дані вигадані (example.test / +000 …), реальних персональних даних немає.
 */
import { sql } from "drizzle-orm";
import type { Db } from "~/db/client.server";
import { makeActor, STAFF_DEFAULT_PERMISSIONS, type Actor } from "~/domain/permissions";
import type { DataToolName } from "~/modules/commands/dispatch.server";
import { OWNER, STAFF } from "../../helpers";

export { OWNER, STAFF };

/** Вимкнений працівник: так його повертає resolveShopifyActor (усі права ролі зняті). */
export const DEACTIVATED: Actor = makeActor({ id: "shopify:deactivated", displayName: "Deactivated", role: "staff", overrides: { revoke: [...STAFF_DEFAULT_PERMISSIONS] } });
/** Підроблений працівник: дозволи фінансів у наборі, але роль staff (обхід resolvePermissions). */
export const FORGED: Actor = { ...STAFF, id: "forged-staff", permissions: new Set([...STAFF.permissions, "finance.view", "finance.manage"]) };

/** Типові коректні входи інструментів даних (номер замовлення — демо #1001). */
export const SAMPLE_INPUTS: Readonly<Record<DataToolName, unknown>> = {
  ot_orders_find: { noWaybill: true },
  ot_order_status: { orderNumber: "1001" },
  ot_problems_summary: {},
  ot_bulk_candidates: { kind: "waybills.create" },
  ot_shipments_overview: {},
  ot_operation_status: {},
  ot_packing_queue: {},
  ot_stock: { mode: "summary" },
  ot_production_status: {},
  ot_restock_recommendations: {},
  ot_form_link: { form: "receive_stock" },
  ot_finance_summary: { period: "thisMonth" },
  ot_finance_order: { orderNumber: "1001" },
  ot_finance_breakdown: { dimension: "top_products" },
  ot_finance_attention: {},
  ot_help: { query: "як створити накладну" },
};

/** Різноманітні входи для сканування відповідей (кожен інструмент — кілька режимів). */
export const SCAN_INPUTS: ReadonlyArray<{ name: DataToolName; input: unknown }> = [
  { name: "ot_orders_find", input: {} },
  { name: "ot_orders_find", input: { noWaybill: true } },
  { name: "ot_orders_find", input: { hasProblems: true, limit: 20 } },
  { name: "ot_orders_find", input: { country: "DE" } },
  { name: "ot_orders_find", input: { problemCategory: "address" } },
  { name: "ot_orders_find", input: { delay: "waiting_waybill" } },
  { name: "ot_order_status", input: { orderNumber: "1001" } },
  { name: "ot_order_status", input: { orderNumber: "1004" } },
  { name: "ot_order_status", input: { orderNumber: "#9001" } },
  { name: "ot_problems_summary", input: {} },
  { name: "ot_problems_summary", input: { category: "address" } },
  { name: "ot_problems_summary", input: { country: "DE", severity: "error" } },
  { name: "ot_bulk_candidates", input: { kind: "waybills.create" } },
  { name: "ot_bulk_candidates", input: { kind: "orders.revalidate" } },
  { name: "ot_bulk_candidates", input: { kind: "orders.resync" } },
  { name: "ot_bulk_candidates", input: { kind: "shipments.refresh_tracking" } },
  { name: "ot_bulk_candidates", input: { kind: "documents.print", docs: ["packing", "invoice", "labels"] } },
  { name: "ot_shipments_overview", input: {} },
  { name: "ot_operation_status", input: {} },
  { name: "ot_packing_queue", input: {} },
  { name: "ot_stock", input: { mode: "summary" } },
  { name: "ot_stock", input: { mode: "low" } },
  { name: "ot_stock", input: { mode: "materials" } },
  { name: "ot_production_status", input: {} },
  { name: "ot_restock_recommendations", input: { limit: 20 } },
  { name: "ot_form_link", input: { form: "receive_stock" } },
  { name: "ot_finance_summary", input: { period: "thisYear", compare: "previous" } },
  { name: "ot_finance_order", input: { orderNumber: "1001" } },
  { name: "ot_finance_breakdown", input: { dimension: "top_products" } },
  { name: "ot_finance_breakdown", input: { dimension: "top_countries" } },
  { name: "ot_finance_breakdown", input: { dimension: "partners" } },
  { name: "ot_finance_breakdown", input: { dimension: "shipping" } },
  { name: "ot_finance_breakdown", input: { dimension: "production" } },
  { name: "ot_finance_attention", input: {} },
  { name: "ot_help", input: { query: "адреса індекс телефон" } },
  { name: "ot_help", input: { query: "finance profit", language: "en" } },
];

export interface FictionalCustomer {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  address1: string;
  city: string;
  postalCode: string;
  note: string;
}

/** Вигадані покупці з унікальними маркерами (щоб сканування не давало хибних збігів із кодами чи назвами товарів). */
export function fictionalCustomer(i: number): FictionalCustomer {
  const tag = String(i).padStart(4, "0");
  return {
    firstName: `Zorinka${tag}`,
    lastName: `Quillfeather${tag}`,
    email: `zq${tag}@example.test`,
    phone: `+000 77${tag} 4411`,
    address1: `Vyhadana vulytsia ${tag}`,
    city: `Vymyslov${tag}`,
    postalCode: `Q${tag}Z`,
    note: `Private note ${tag} please call`,
  };
}

const COUNTRIES = ["DE", "PL", "FR", "GB", "US", "IT", "ES", "UA"] as const;
const STATUSES = ["paid", "awaiting_review", "needs_correction", "waybill_created", "awaiting_picking", "packed", "handed_to_carrier", "in_transit", "delivered", "delivery_problem", "cancelled"] as const;
const PROBLEM_CODES = ["POSTAL_CODE_MISSING", "PHONE_INVALID", "ADDRESS_MISSING", "CARRIER_REJECTED", "SHOPIFY_ORDER_CHANGED", "DELIVERY_PROBLEM"] as const;

/**
 * N замовлень із вигаданими покупцями (номери #9001…), позиції з довгою назвою товару (перевірка обрізання), проблеми
 * (з пропозиціями-значеннями, які теж не повинні потрапити у відповідь), накладні (створені / передані / доставлені /
 * видалені перевізником) з номерами накладних і трек-номерами, які також не повинні потрапити у відповідь.
 */
export async function seedFictionalOrders(db: Db, count: number, now: Date): Promise<FictionalCustomer[]> {
  const customers: FictionalCustomer[] = [];
  const longTitle = `Extremely long fictional product title ${"X".repeat(150)}`;
  for (let i = 1; i <= count; i++) {
    const c = fictionalCustomer(i);
    customers.push(c);
    const status = STATUSES[i % STATUSES.length]!;
    const country = COUNTRIES[i % COUNTRIES.length]!;
    const placed = new Date(now.getTime() - (i % 240) * 3600_000 - 3600_000);
    const res = (await db.execute(sql`insert into "orders" ("source", "order_number", "status", "currency", "subtotal", "total", "email", "contact_phone",
          "ship_first_name", "ship_last_name", "ship_address1", "ship_city", "ship_postal_code", "ship_country_code", "ship_phone", "note",
          "priority", "placed_at", "created_at")
        values ('demo', ${`#${9000 + i}`}, ${status}, 'EUR', '10.00', '12.00', ${c.email}, ${c.phone}, ${c.firstName}, ${c.lastName},
          ${c.address1}, ${c.city}, ${c.postalCode}, ${country}, ${c.phone}, ${c.note}, ${i % 3}, ${placed.toISOString()}::timestamptz, ${placed.toISOString()}::timestamptz)
        returning "id"`)) as unknown as { rows: Array<{ id: string }> };
    const orderId = res.rows[0]!.id;
    await db.execute(sql`insert into "order_line_items" ("order_id", "title", "variant_title", "sku", "quantity", "unit_price", "currency", "position")
      values (${orderId}, ${longTitle}, ${`Variant ${"Y".repeat(100)}`}, ${`SKU-FICT-${i % 7}`}, 1, '10.00', 'EUR', 0),
             (${orderId}, ${`Fictional item ${i}`}, null, ${`SKU-FICT-B${i % 5}`}, 2, '5.00', 'EUR', 1)`);
    if (i % 2 === 0) {
      const code = PROBLEM_CODES[i % PROBLEM_CODES.length]!;
      await db.execute(sql`insert into "issues" ("order_id", "code", "severity", "status", "field", "params", "suggestion", "fingerprint")
        values (${orderId}, ${code}, ${i % 4 === 0 ? "error" : "warning"}, 'open', 'shipping.postalCode',
          ${JSON.stringify({ value: c.postalCode, city: c.city })}::jsonb,
          ${JSON.stringify({ field: "shipping.postalCode", candidates: [c.postalCode, `${c.city} 2`] })}::jsonb, ${`${orderId}:${code}:x`})`);
    }
    const shipped = ["waybill_created", "awaiting_picking", "packed", "handed_to_carrier", "in_transit", "delivered", "delivery_problem"].includes(status);
    if (shipped) {
      const handed = ["handed_to_carrier", "in_transit", "delivered", "delivery_problem"].includes(status);
      const delivered = status === "delivered";
      const tracking = i % 2 === 0 && !handed ? "cancelled" : delivered ? "delivered" : handed ? "in_transit" : null;
      await db.execute(sql`insert into "shipments" ("order_id", "carrier_code", "mode", "status", "carrier_reference", "waybill_number", "tracking_number",
          "tracking_status", "carrier_status_text", "handed_over_at", "delivered_at", "carrier_status_at", "last_tracked_at", "created_by", "created_at")
        values (${orderId}, 'test', 'test', 'created', ${`OT-FICT-${i}`}, ${`20450${String(i).padStart(9, "0")}`}, ${`TRK${i}FICT`},
          ${tracking}, ${`Recipient ${c.lastName} at ${c.address1}`},
          ${handed ? new Date(placed.getTime() + 3600_000).toISOString() : null}::timestamptz,
          ${delivered ? new Date(placed.getTime() + 7200_000).toISOString() : null}::timestamptz,
          ${handed ? placed.toISOString() : null}::timestamptz, ${placed.toISOString()}::timestamptz, 'test', ${placed.toISOString()}::timestamptz)`);
    }
  }
  return customers;
}

/** Значення персональних даних, яких не повинно бути в жодній відповіді (рядкові значення відповіді). */
export function piiNeedles(customers: readonly FictionalCustomer[]): string[] {
  const out: string[] = [];
  for (const c of customers) {
    out.push(c.firstName, c.lastName, c.email, c.phone, c.phone.replace(/\D/g, ""), c.address1, c.city, c.postalCode, c.note);
  }
  return out;
}

/** Усі рядкові значення JSON (рекурсивно). */
export function stringValues(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringValues(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) stringValues(v, out);
  return out;
}
