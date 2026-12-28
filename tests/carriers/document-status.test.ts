import { describe, expect, it } from "vitest";
import { hasKey, makeT } from "~/i18n";
import { localizeParams } from "~/i18n/localize";
import { DOCUMENT_STATUSES, DOCUMENT_STATUS_PREFIX, documentStatusOf } from "~/integrations/carriers/document-status";
import { listRowSnapshot } from "~/integrations/carriers/nova-post/tracking-sources";

/** Стан документа накладної («doc:Accepted») на екрані — словами, а не технічним кодом. */
describe("document status of a waybill", () => {
  it("reads the document state and never mistakes a movement code for it", () => {
    expect(documentStatusOf("doc:Accepted")).toBe("accepted");
    expect(documentStatusOf(" doc:ReadyToShip ")).toBe("readytoship");
    expect(documentStatusOf("doc:SomethingNew")).toBe("other");
    expect(documentStatusOf("doc:")).toBe("other");
    for (const code of ["9", "120", "Accepted", "", null, undefined]) expect(documentStatusOf(code)).toBeNull();
  });

  it("the waybill list writes exactly this form", () => {
    const now = new Date("2026-12-28T12:00:00Z");
    for (const status of ["Draft", "ReadyToShip", "Accepted", "Issued", "Returned", "Utilized"]) {
      const s = listRowSnapshot({ number: "20450000000001", status, onlineTracking: [] }, "20450000000001", now);
      expect(s?.carrierStatusCode).toBe(`${DOCUMENT_STATUS_PREFIX}${status}`);
      expect(documentStatusOf(s?.carrierStatusCode)).toBe(status.toLowerCase());
      expect(s?.confirmsHandover).toBe(false);
    }
  });

  it("every state has a text in both languages", () => {
    for (const status of [...DOCUMENT_STATUSES, "other"] as const) {
      const key = `tracking.document.${status}`;
      expect(hasKey(key), key).toBe(true);
      expect(makeT("uk")(key)).not.toBe(makeT("en")(key));
    }
  });
});

describe("problem texts", () => {
  it("a document state in the parameters of a problem is shown in words, a movement code stays as it is", () => {
    const t = makeT("uk");
    expect(localizeParams({ carrier: "Nova Post", code: "doc:Returned" }, t, "uk")).toEqual({ carrier: "Nova Post", code: "Посилку повернуто відправнику" });
    expect(localizeParams({ carrier: "Nova Post", code: "102" }, t, "uk")).toEqual({ carrier: "Nova Post", code: "102" });
  });
});
