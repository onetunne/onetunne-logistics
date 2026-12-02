/**
 * Етап 7 (S7-4): переклади модуля sidekick (app/i18n/messages/sidekick.ts) і рендер кнопки uk/en (справжній React,
 * серверний рендер); вставка кнопки в оболонку (components/layout.tsx) — лише у вбудованому режимі.
 */
import fs from "node:fs";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AskSidekickPanel, sidekickQuestions, sidekickT } from "~/components/ask-sidekick";
import { DICTIONARIES } from "~/i18n";
import sidekick from "~/i18n/messages/sidekick";

const OWN_FILES = [
  "app/components/ask-sidekick.tsx",
  "app/pages/sidekick-shipment.tsx",
  "app/hooks/use-sidekick-intent.ts",
  "app/hooks/use-staging-tools.ts",
  "app/hooks/use-form-prefill.ts",
];

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");

describe("sidekick messages", () => {
  it("identical uk/en key sets, no empty strings, all keys prefixed sidekick.", () => {
    expect(Object.keys(sidekick.en).sort()).toEqual(Object.keys(sidekick.uk).sort());
    for (const [k, v] of [...Object.entries(sidekick.uk), ...Object.entries(sidekick.en)]) {
      expect(k.startsWith("sidekick."), k).toBe(true);
      expect(v.trim().length, k).toBeGreaterThan(0);
    }
  });

  it("the same placeholders in uk and en", () => {
    const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort();
    for (const k of Object.keys(sidekick.uk)) expect(ph(sidekick.en[k]!), k).toEqual(ph(sidekick.uk[k]!));
  });

  it("no key collides with another message module (safe to register in MESSAGE_MODULES)", () => {
    const own = new Set(Object.keys(sidekick.uk));
    const registered = Object.keys(DICTIONARIES.uk).filter((k) => own.has(k));
    // Якщо модуль уже зареєстровано — значення ті самі (той самий модуль), інакше перетинів немає.
    for (const k of registered) expect(DICTIONARIES.uk[k]).toBe(sidekick.uk[k]);
  });

  it("every literal sk(\"…\") key used in S7-4 files exists; every key is used (literal or a dynamic family)", () => {
    const src = OWN_FILES.map((f) => fs.readFileSync(f, "utf8")).join("\n");
    const used = new Set([...src.matchAll(/\bsk\(\s*["'](sidekick\.[a-zA-Z0-9_.]+)["']/g)].map((x) => x[1]!));
    for (const k of used) expect(sidekick.uk[k], k).toBeDefined();
    const dynamic = ["sidekick.q.", "sidekick.shipment.action."];
    const unused = Object.keys(sidekick.uk).filter((k) => !used.has(k) && !dynamic.some((d) => k.startsWith(d)));
    expect(unused).toEqual([]);
  });

  it("translator: language → Ukrainian → key; {param} substitution", () => {
    expect(sidekickT("en")("sidekick.ask.button")).toBe("Ask Sidekick");
    expect(sidekickT("uk")("sidekick.ask.button")).toBe("Запитати Sidekick");
    expect(sidekickT("en")("sidekick.missing.key")).toBe("sidekick.missing.key");
    expect(sidekickT("en")("sidekick.shipment.title", { number: "#1850" })).toBe("Sidekick: waybill of order #1850");
  });
});

describe("AskSidekickPanel server render (uk/en, 320 px)", () => {
  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: button label, help, the section questions; long questions wrap`, () => {
      const t = sidekickT(locale);
      const questions = sidekickQuestions(locale, "warehouse");
      const html = renderToString(h(AskSidekickPanel, { questions, status: { status: "idle" }, onAsk: () => {}, sk: t }));
      expect(html).toContain(esc(sidekick[locale]["sidekick.ask.button"]!));
      expect(html).toContain(esc(sidekick[locale]["sidekick.ask.help"]!));
      for (const q of questions) expect(html).toContain(esc(q.text));
      expect(html).toContain('data-sidekick-question="sidekick.q.warehouse.1"');
      expect(html).toMatch(/white-space:normal/);
      expect(html).toContain('role="status"');
      expect(html).not.toMatch(/<a\b[^>]*href=/);
    });

    it(`${locale}: status lines (sent / refused / uncertain)`, () => {
      const t = sidekickT(locale);
      const q = sidekickQuestions(locale, "orders");
      const sent = renderToString(h(AskSidekickPanel, { questions: q, status: { status: "sent" }, onAsk: () => {}, sk: t }));
      expect(sent).toContain(esc(sidekick[locale]["sidekick.ask.sent"]!));
      const refused = renderToString(h(AskSidekickPanel, { questions: q, status: { status: "refused", reason: "policy" }, onAsk: () => {}, sk: t }));
      expect(refused).toContain(esc(sidekick[locale]["sidekick.ask.refused"]!.replace("{reason}", "policy")));
      const uncertain = renderToString(h(AskSidekickPanel, { questions: q, status: { status: "uncertain" }, onAsk: () => {}, sk: t }));
      expect(uncertain).toContain(esc(sidekick[locale]["sidekick.ask.uncertain"]!));
      const sending = renderToString(h(AskSidekickPanel, { questions: q, status: { status: "sending" }, onAsk: () => {}, sk: t }));
      expect((sending.match(/disabled=""/g) ?? []).length).toBe(q.length);
    });
  }
});

describe("shell insertion (components/layout.tsx)", () => {
  it("exactly one <AskSidekick /> and only in the embedded app", () => {
    const src = fs.readFileSync("app/components/layout.tsx", "utf8");
    expect(src.match(/<AskSidekick\b/g)?.length).toBe(1);
    expect(src).toContain("{embedded ? <AskSidekick /> : null}");
  });
});
