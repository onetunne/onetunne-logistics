import { expect, it } from "vitest";
import { addressShape } from "~/modules/ops/checks.server";

it("the address shape shows no street name and no number", () => {
  expect(addressShape("High Street 12A, Flat 3")).toBe("w w m, w 9");
  expect(addressShape("вул. Нова 7/2")).toBe("w. w 9/9");
  expect(addressShape(null)).toBeNull();
});
