import { describe, expect, it } from "vitest";
import { guardSubmit, SUBMIT_GUARD_ATTR, SUBMIT_GUARD_MAX_MS } from "~/components/submit-guard";

/** Мінімальна імітація <form> (тести без DOM): лише атрибути. */
function fakeForm(attrs: Record<string, string>) {
  const a = new Map(Object.entries(attrs));
  return {
    getAttribute: (n: string) => a.get(n) ?? null,
    setAttribute: (n: string, v: string) => void a.set(n, v),
    hasAttribute: (n: string) => a.has(n),
    removeAttribute: (n: string) => void a.delete(n),
  } as unknown as HTMLFormElement;
}

describe("submit guard (double submit)", () => {
  it("blocks a second POST submission of the same form while the first is in flight", () => {
    const form = fakeForm({ method: "post" });
    expect(guardSubmit(form, 1000)).toBe("allow");
    expect(form.getAttribute(SUBMIT_GUARD_ATTR)).toBe("1000");
    expect(guardSubmit(form, 1200)).toBe("block");
    // Після запасного часу — знову можна (на випадок відповіді без навігації).
    expect(guardSubmit(form, 1000 + SUBMIT_GUARD_MAX_MS + 1)).toBe("allow");
  });

  it("allows after the guard is cleared (navigation finished)", () => {
    const form = fakeForm({ method: "POST" });
    expect(guardSubmit(form, 1)).toBe("allow");
    form.removeAttribute(SUBMIT_GUARD_ATTR);
    expect(guardSubmit(form, 2)).toBe("allow");
  });

  it("never blocks GET forms (filters, search) or forms that allow repeats (scanning)", () => {
    const get = fakeForm({});
    expect(guardSubmit(get, 1)).toBe("allow");
    expect(guardSubmit(get, 2)).toBe("allow");
    const scan = fakeForm({ method: "post", "data-ot-allow-repeat": "" });
    expect(guardSubmit(scan, 1)).toBe("allow");
    expect(guardSubmit(scan, 2)).toBe("allow");
  });
});
