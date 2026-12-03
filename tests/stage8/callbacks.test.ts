/**
 * Етап 8 (S8-0): маршрути й кодек даних кнопок — docs/stage8-design.md §7 (Telegram callback_data 1–64 байти, T49).
 */
import { describe, expect, it } from "vitest";
import { decodeRoute, encodeRoute, MAX_CALLBACK_BYTES, NS, utf8Bytes, VERBS } from "~/modules/messenger/callbacks";

const UUID = "0b5f1c9e-3d7a-4e21-9c4b-7f2a6d8e1a01";

describe("messenger callbacks", () => {
  it("encodes and decodes canonical routes", () => {
    const data = encodeRoute(NS.orders, VERBS.orders.card, UUID);
    expect(data).toBe(`o:c:${UUID}`);
    expect(decodeRoute(data)).toEqual({ ns: "o", verb: "c", args: [UUID] });
    expect(decodeRoute(encodeRoute(NS.confirm, VERBS.confirm.yes, UUID))).toEqual({ ns: "cf", verb: "y", args: [UUID] });
    expect(decodeRoute(encodeRoute(NS.orders, VERBS.orders.byCountry, "DE", 2))).toEqual({ ns: "o", verb: "ctry", args: ["DE", "2"] });
    expect(decodeRoute("m:m")).toEqual({ ns: "m", verb: "m", args: [] });
  });

  it("the longest canonical routes fit a Telegram button (≤ 64 bytes)", () => {
    for (const data of [
      encodeRoute(NS.waybills, VERBS.waybills.sendDocument, UUID, "own_invoice"),
      encodeRoute(NS.orders, VERBS.orders.editField, UUID, "postalCode"),
      encodeRoute(NS.settings, VERBS.settings.language, "en"),
    ]) {
      expect(utf8Bytes(data)).toBeLessThanOrEqual(MAX_CALLBACK_BYTES);
    }
  });

  it("refuses parts that are not ASCII-safe or do not fit", () => {
    expect(() => encodeRoute("O", "c")).toThrow();
    expect(() => encodeRoute("o", "C")).toThrow();
    expect(() => encodeRoute("o", "c", "a:b")).toThrow();
    expect(() => encodeRoute("o", "c", "з")).toThrow();
    expect(() => encodeRoute("o", "c", "x".repeat(40), "y".repeat(40))).toThrow();
  });

  it("decodes forged or malformed data to null", () => {
    for (const bad of ["", "o", ":c", "o:", "o:c:", "o:c:a b", "toolong:c", "o:c:" + "z".repeat(80), "o:c:Ї", "o:c:<script>"]) {
      expect(decodeRoute(bad), bad).toBeNull();
    }
  });
});
