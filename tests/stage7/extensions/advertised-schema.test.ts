/**
 * Оголошені Sidekick схеми входу (app/modules/commands/advertised-schema.ts): стиснення під ліміти Shopify
 * (inputSchema ≤ 1 KB, файл наміру ≤ 2 KB — знайдено при `shopify app deploy`), лише поки не вміщується;
 * сервер і далі перевіряє повною zod-схемою каталогу.
 */
import { describe, expect, it } from "vitest";
import { advertisedToolInputSchema, compactSchemaToFit, jsonBytes } from "~/modules/commands/advertised-schema";
import { commandToolByName, toolJsonSchema } from "~/modules/commands/catalog";

const big = () => ({
  type: "object",
  properties: {
    status: { description: "Any of.", minItems: 1, maxItems: 5, type: "array", items: { type: "string", enum: ["paid", "packed"] } },
    from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    code: { type: "string", pattern: "^[A-Z]+$", maxLength: 10, description: "Code." },
    priority: { type: "string", enum: ["normal", "high"] },
    note: { type: "string", description: "x".repeat(200) },
  },
  required: ["status"],
  additionalProperties: false,
});

describe("compactSchemaToFit", () => {
  it("a schema that fits is returned unchanged (a copy, the original is not mutated)", () => {
    const s = big();
    const out = compactSchemaToFit(s, jsonBytes, 10_000, "t");
    expect(out).toEqual(s);
    expect(out).not.toBe(s);
  });

  it("compacts step by step only as far as needed: noise first, the date pattern becomes a YYYY-MM-DD hint", () => {
    const s = big();
    const noNoise = big() as any;
    delete noNoise.additionalProperties;
    delete noNoise.properties.status.minItems;
    const out = compactSchemaToFit(s, jsonBytes, jsonBytes(noNoise), "t") as any;
    expect(out).toEqual(noNoise);
    expect(out.additionalProperties).toBeUndefined();
    expect(out.properties.status.minItems).toBeUndefined();
    expect(out.properties.status.maxItems).toBe(5);
    expect(out.properties.from.pattern).toBe("^\\d{4}-\\d{2}-\\d{2}$");
    const tighter = compactSchemaToFit(s, jsonBytes, jsonBytes(out) - 1, "t") as any;
    expect(tighter.properties.from.pattern).toBeUndefined();
    expect(tighter.properties.from.description).toContain("YYYY-MM-DD");
    expect(tighter.properties.code.pattern).toBe("^[A-Z]+$");
    expect(big()).toEqual(s);
  });

  it("drops omittable optional fields in order, never a required one; throws when it still does not fit", () => {
    const s = big();
    const out = compactSchemaToFit(s, jsonBytes, 250, "t", ["note", "priority"]) as any;
    expect(out.properties.note).toBeUndefined();
    expect(out.required).toEqual(["status"]);
    expect(out.properties.status.items.enum).toEqual(["paid", "packed"]);
    expect(jsonBytes(out)).toBeLessThanOrEqual(250);
    expect(() => compactSchemaToFit(s, jsonBytes, 50, "t", ["note"])).toThrow(/t: advertised schema is \d+ bytes/);
    expect(() => compactSchemaToFit(s, jsonBytes, 50, "t", ["status"])).toThrow(/omittable field status is not an optional input field/);
    expect(() => compactSchemaToFit(s, jsonBytes, 50, "t", ["missing"])).toThrow(/omittable field missing/);
  });

  it("nested omittable paths (filter.priority) and the measure of an enclosing file", () => {
    const s = { type: "object", properties: { filter: { type: "object", properties: { a: { type: "string", description: "y".repeat(300) }, b: { type: "boolean" } } } } };
    const file = (x: unknown) => jsonBytes({ wrapper: "z".repeat(100), schema: x });
    const out = compactSchemaToFit(s, file, 250, "t", ["filter.a"]) as any;
    expect(Object.keys(out.properties.filter.properties)).toEqual(["b"]);
    expect(file(out)).toBeLessThanOrEqual(250);
  });
});

describe("catalog tools as advertised", () => {
  it("ot_orders_find keeps the main filters and limits; the server schema still accepts the omitted fields", () => {
    const t = commandToolByName("ot_orders_find")!;
    const adv = advertisedToolInputSchema(toolJsonSchema(t.input, "input"), t.name, t.sidekickOmittable ?? []) as any;
    expect(jsonBytes(adv)).toBeLessThanOrEqual(1000);
    for (const k of ["status", "country", "noWaybill", "delay", "placedFrom", "placedTo", "limit"]) expect(Object.keys(adv.properties)).toContain(k);
    expect(adv.properties.status.items.enum).toContain("paid");
    expect(t.input.safeParse({ priority: "urgent", problemCategory: "address" }).success).toBe(true);
    expect(t.input.safeParse({ priority: "nope" }).success).toBe(false);
  });

  it("small schemas are advertised exactly as the catalog defines them", () => {
    const t = commandToolByName("ot_stock")!;
    const full = toolJsonSchema(t.input, "input");
    expect(advertisedToolInputSchema(full, t.name, t.sidekickOmittable ?? [])).toEqual(full);
  });
});
