import { expect, it } from "vitest";
import { recipientFieldNames, registrationAddressGiven } from "~/integrations/carriers/nova-post/shipment-list";
import { addressShape } from "~/modules/ops/checks.server";

it("the address shape shows no street name and no number", () => {
  expect(addressShape("High Street 12A, Flat 3")).toBe("w w m, w 9");
  expect(addressShape("вул. Нова 7/2")).toBe("w. w 9/9");
  expect(addressShape(null)).toBeNull();
});

it("the registration check says only whether the address was given", () => {
  const raw = (reg: unknown) => ({ recipient: { countryCode: "DE", name: "x", registrationAddressRecipient: reg } });
  expect(registrationAddressGiven(raw({ city: "Berlin", street: "" }))).toEqual({ country: "DE", given: true });
  expect(registrationAddressGiven(raw({ city: "", street: null }))).toEqual({ country: "DE", given: false });
  expect(registrationAddressGiven(raw(null))).toEqual({ country: "DE", given: false });
  expect(registrationAddressGiven({})).toBeNull();
  expect(recipientFieldNames(raw({ city: "Berlin" }))).toEqual(["countryCode", "name", "registrationAddressRecipient"]);
  expect(recipientFieldNames(null)).toEqual([]);
});
