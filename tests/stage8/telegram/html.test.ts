/**
 * Етап 8 (S8-1B): HTML для Telegram — docs/stage8-design.md §6 (T67 / T73: 1–4096 символів після розбору сутностей;
 * T82: підпис 0–1024; T98 / T99: екранування й лише чотири іменовані сутності).
 */
import { describe, expect, it } from "vitest";
import {
  escapeHtml,
  htmlVisibleLength,
  splitAtLastLineBreak,
  splitHtmlMessage,
  truncateCaption,
  truncatePlain,
} from "~/integrations/telegram/html";
import { TELEGRAM_LIMITS } from "~/integrations/telegram/limits";

/** Перевірка коректності частини: теги збалансовані, кожен «&» — початок сутності, немає розірваних сурогатних пар. */
function expectWellFormed(html: string) {
  const stack: string[] = [];
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)[^<>]*>/g)) {
    if (m[1] === "/") expect(stack.pop(), `closing </${m[2]}> in ${html.slice(0, 60)}`).toBe(m[2]);
    else stack.push(m[2]!);
  }
  expect(stack, "every tag is closed").toEqual([]);
  for (const m of html.matchAll(/&/g)) expect(html.slice(m.index!)).toMatch(/^&(lt|gt|amp|quot|#\d+|#x[0-9a-f]+);/i);
  for (let i = 0; i < html.length; i++) {
    const c = html.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = html.charCodeAt(i + 1);
      expect(next >= 0xdc00 && next <= 0xdfff, "high surrogate followed by a low one").toBe(true);
      i += 1;
    } else expect(c >= 0xdc00 && c <= 0xdfff, "no lone low surrogate").toBe(false);
  }
}

describe("escapeHtml (T98, T99)", () => {
  it("escapes &, <, > and \" with the named entities Telegram supports", () => {
    expect(escapeHtml(`<b>"Олена" & Co</b> 'x'`)).toBe("&lt;b&gt;&quot;Олена&quot; &amp; Co&lt;/b&gt; 'x'");
    expect(escapeHtml("#1001 — DE")).toBe("#1001 — DE");
    const named = [...escapeHtml(`&<>"'`).matchAll(/&([a-z]+);/g)].map((m) => m[1]);
    expect(new Set(named)).toEqual(new Set(["amp", "lt", "gt", "quot"]));
  });
});

describe("htmlVisibleLength (T67: after entity parsing)", () => {
  it("does not count tags, counts an entity as one character and a newline as one", () => {
    expect(htmlVisibleLength('<b>A</b> <a href="https://x.example/?a=1&amp;b=2">link</a>')).toBe(6);
    expect(htmlVisibleLength("&lt;&gt;&amp;&quot;&#39;&#x41;")).toBe(6);
    expect(htmlVisibleLength("a\nb")).toBe(3);
    expect(htmlVisibleLength("😀")).toBe(2); // UTF-16: не менше за кількість кодових точок
    expect(htmlVisibleLength("&#128512;")).toBe(2);
  });
});

describe("splitHtmlMessage (≤ 4096, only at line breaks outside tags)", () => {
  const LIMIT = TELEGRAM_LIMITS.messageTextMax;

  it("returns short text unchanged as one part; text with nothing visible gives no part at all (D14)", () => {
    const html = "<b>Замовлення #1001</b>\nDE · оплачено";
    expect(splitHtmlMessage(html)).toEqual([html]);
    for (const blank of ["", "   ", "\n\n", "<b> </b>\n<i></i>", "&#32;&#x20;\u00a0", " ".repeat(5000)]) expect(splitHtmlMessage(blank), JSON.stringify(blank.slice(0, 20))).toEqual([]);
    expect(splitHtmlMessage("&amp;")).toEqual(["&amp;"]);
  });

  it("never produces an empty or whitespace-only part: blank lines, space runs, tag-only and entity-space lines are dropped (D14)", () => {
    const blankOf = (p: string) => p.replace(/<[^>]+>/g, "").replace(/&#(?:32|x20|160|xa0);/gi, " ").trim() === "";
    const cases: Array<[string, number, string[]]> = [
      // Рядок із самих пробілів між частинами.
      [`${"a".repeat(90)}\n${" ".repeat(50)}\n${"b".repeat(90)}`, 100, ["a".repeat(90), "b".repeat(90)]],
      // Рядок лише з тегом і пробілом, що не вміщається ні в попередню, ні в наступну частину.
      [`<b>${"a".repeat(99)}</b>\n<i> </i>\n${"b".repeat(99)}`, 100, [`<b>${"a".repeat(99)}</b>`, "b".repeat(99)]],
      // Пробіли сутностями.
      [`${"a".repeat(90)}\n${"&#32;".repeat(40)}\n${"b".repeat(90)}`, 100, ["a".repeat(90), "b".repeat(90)]],
    ];
    for (const [html, limit, expected] of cases) expect(splitHtmlMessage(html, limit)).toEqual(expected);
    // Довгий рядок, поділений посеред пробілів: жодна частина — не самі пробіли, текст не втрачено.
    const long = `x${" ".repeat(250)}y`;
    const parts = splitHtmlMessage(long, 100);
    expect(parts.length).toBeGreaterThan(0);
    for (const p of parts) {
      expect(blankOf(p), JSON.stringify(p.slice(0, 10))).toBe(false);
      expect(htmlVisibleLength(p)).toBeLessThanOrEqual(100);
    }
    expect(parts.join("").replace(/\s/g, "")).toBe("xy");
    // Fuzz: випадкові рядки з пробілами й порожніми рядками — жодної порожньої частини.
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 200; i++) {
      const lines = Array.from({ length: 1 + Math.floor(rnd() * 30) }, () => {
        const r = rnd();
        return r < 0.3 ? " ".repeat(Math.floor(rnd() * 120)) : r < 0.4 ? "" : r < 0.5 ? `<b>${" ".repeat(Math.floor(rnd() * 5))}</b>` : "w".repeat(1 + Math.floor(rnd() * 60)) + " ".repeat(Math.floor(rnd() * 80));
      });
      for (const p of splitHtmlMessage(lines.join("\n"), 64)) {
        expect(blankOf(p)).toBe(false);
        expect(htmlVisibleLength(p)).toBeLessThanOrEqual(64);
        expectWellFormed(p);
      }
    }
  });

  it("splits a long list at top-level line breaks into parts ≤ 4096 that rejoin into the original", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `<b>#${1000 + i}</b> · DE · <i>оплачено</i> · <code>NP${i}</code> &amp; ще`);
    const html = lines.join("\n");
    expect(htmlVisibleLength(html)).toBeGreaterThan(LIMIT * 2);
    const parts = splitHtmlMessage(html);
    expect(parts.length).toBeGreaterThanOrEqual(3);
    for (const p of parts) {
      expect(htmlVisibleLength(p)).toBeLessThanOrEqual(LIMIT);
      expectWellFormed(p);
    }
    expect(parts.join("\n")).toBe(html);
  });

  it("never splits at a line break inside a tag", () => {
    const block = `<code>${Array.from({ length: 30 }, (_, i) => `рядок ${i}`).join("\n")}</code>`;
    const html = ["Заголовок", block, "Кінець"].join("\n");
    const parts = splitHtmlMessage(html, 260);
    for (const p of parts) {
      expectWellFormed(p);
      expect(htmlVisibleLength(p)).toBeLessThanOrEqual(260);
    }
    // Блок code (≈ 250 символів) лишається в одній частині цілим.
    expect(parts.some((p) => p === block || p.includes(block))).toBe(true);
  });

  it("splits a single over-long line safely: tags closed and reopened, entities and emoji intact, at a space if possible", () => {
    const words = Array.from({ length: 900 }, (_, i) => `слово${i}&amp;😀`).join(" ");
    const html = `<b>Початок <a href="https://x.example/o?id=1&amp;s=2">${words}</a> кінець</b>`;
    const parts = splitHtmlMessage(html, 1000);
    expect(parts.length).toBeGreaterThan(5);
    for (const p of parts) {
      expect(htmlVisibleLength(p)).toBeLessThanOrEqual(1000);
      expectWellFormed(p);
      expect(p.startsWith("<b>")).toBe(true);
    }
    // Поділ — на пробілі: жодна частина, крім останньої, не обриває слово посередині.
    for (const p of parts.slice(0, -1)) expect(p.replace(/<[^>]+>/g, "")).toMatch(/ $/);
    // Видимий текст після склеювання не змінився.
    const visible = (s: string) => s.replace(/<[^>]+>/g, "");
    expect(parts.map(visible).join("")).toBe(visible(html));
  });

  it("splits a line without spaces at an atom boundary", () => {
    const html = `<i>${"Ж".repeat(250)}</i>`;
    const parts = splitHtmlMessage(html, 100);
    expect(parts).toHaveLength(3);
    for (const p of parts) {
      expectWellFormed(p);
      expect(htmlVisibleLength(p)).toBeLessThanOrEqual(100);
    }
  });

  it("drops blank lines at part boundaries and rejects a limit < 2", () => {
    const html = `${"a".repeat(90)}\n\n\n${"b".repeat(90)}`;
    expect(splitHtmlMessage(html, 100)).toEqual(["a".repeat(90), "b".repeat(90)]);
    expect(() => splitHtmlMessage("abc", 1)).toThrow(RangeError);
  });
});

describe("splitAtLastLineBreak", () => {
  it("splits at the last top-level line break, or returns null", () => {
    expect(splitAtLastLineBreak("Привіт\n<b>Оберіть розділ</b>")).toEqual(["Привіт", "<b>Оберіть розділ</b>"]);
    expect(splitAtLastLineBreak("a\nb\nc")).toEqual(["a\nb", "c"]);
    expect(splitAtLastLineBreak("<b>a\nb</b>")).toBeNull();
    expect(splitAtLastLineBreak("одним рядком")).toBeNull();
    expect(splitAtLastLineBreak("a\n")).toBeNull();
    // Частина з самих пробілів / тегів — не частина (D14).
    expect(splitAtLastLineBreak("a\n   ")).toBeNull();
    expect(splitAtLastLineBreak("a\nb\n<i> </i>")).toEqual(["a", "b\n<i> </i>"]);
  });
});

describe("truncateCaption (T82: 0–1024)", () => {
  it("keeps captions within the limit unchanged", () => {
    expect(truncateCaption("Етикетка <b>#1001</b>")).toBe("Етикетка <b>#1001</b>");
  });

  it("cuts long captions to ≤ 1024 visible characters with an ellipsis, closing open tags, never inside a tag or entity", () => {
    const html = `<b>Інвойс</b> ${"&amp;".repeat(600)}<i>${"x".repeat(800)}</i>`;
    const out = truncateCaption(html);
    expect(htmlVisibleLength(out)).toBe(TELEGRAM_LIMITS.captionMax);
    expect(out.endsWith("…</i>")).toBe(true);
    expectWellFormed(out);
    const short = truncateCaption(`<a href="https://x.example/?a=1&amp;b=2">${"я".repeat(50)}</a>`, 10);
    expect(short).toBe(`<a href="https://x.example/?a=1&amp;b=2">${"я".repeat(9)}…</a>`);
  });
});

describe("truncatePlain (T78: answer ≤ 200; T52 / T55: placeholder ≤ 64)", () => {
  it("cuts to max UTF-16 units with an ellipsis and never splits a surrogate pair", () => {
    expect(truncatePlain("abc", 200)).toBe("abc");
    expect(truncatePlain("x".repeat(250), 200)).toHaveLength(200);
    const out = truncatePlain(`${"a".repeat(198)}😀😀`, 200);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).toBe(`${"a".repeat(198)}…`);
  });
});
