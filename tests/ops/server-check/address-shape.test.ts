import { expect, it } from "vitest";
import { recipientFieldNames, registrationAddressUse } from "~/integrations/carriers/nova-post/shipment-list";
import { addressShape } from "~/modules/ops/checks.server";

it("the address shape shows no street name and no number", () => {
  expect(addressShape("High Street 12A, Flat 3")).toBe("w w m, w 9");
  expect(addressShape("вул. Нова 7/2")).toBe("w. w 9/9");
  expect(addressShape(null)).toBeNull();
});

it("the registration check says only whether the address was given and matches the delivery address", () => {
  const delivery = { city: "Berlin", street: "Teststraße", building: "5", postCode: "10178" };
  const raw = (reg: unknown, key = "registrationAddressParts") => ({ recipient: { countryCode: "DE", name: "x", addressParts: delivery, [key]: reg } });
  expect(registrationAddressUse(raw({ ...delivery, city: " berlin " }))).toEqual({ country: "DE", use: "same", differs: [] });
  expect(registrationAddressUse(raw({ city: "Berlin", street: "Teststraße", building: "5", zipCode: "10178" }, "registrationAddressRecipient"))).toMatchObject({ use: "same" });
  expect(registrationAddressUse(raw({ ...delivery, building: "7", postCode: "" }))).toEqual({ country: "DE", use: "different", differs: ["building", "postCode"] });
  for (const none of [null, undefined, [], {}, { city: "", street: null }]) expect(registrationAddressUse(raw(none))).toEqual({ country: "DE", use: "absent", differs: [] });
  expect(registrationAddressUse({})).toBeNull();
  expect(recipientFieldNames(raw(null))).toEqual(["addressParts", "countryCode", "name", "registrationAddressParts"]);
  expect(recipientFieldNames(null)).toEqual([]);
});
