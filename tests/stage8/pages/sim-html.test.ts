/**
 * Етап 8 (S8-3B): безпечне відображення HTML повідомлень бота в симуляторі (app/pages/telegram-simulator.tsx).
 * HTML нашого рендерера вважається НЕДОВІРЕНИМ: sanitizeSimHtml лишає тільки b, i, code, a з https-адресою й переноси
 * рядків; усе інше (script, on*-атрибути, javascript:, data:, style, вкладені / незакриті теги) — відкидається або стає
 * текстом, який React екранує. Також: подання рядків чату (кнопки, клавіатура, документи без base64). Розбір тексту поля
 * введення (тим самим правилом, що вебхук Telegram) перевіряє telegram-simulator.test.ts через дію сторінки.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { createElement as h, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import {
  buildChatView,
  decodeEntities,
  isCallbackData,
  safeContentType,
  safeFileName,
  safeHttpsUrl,
  sanitizeSimHtml,
  simNodesText,
  type SimNode,
} from "~/pages/telegram-simulator";
import type { SimMessage } from "~/modules/messenger/simulator/chat.server";

/** Усі посилання дерева. */
function hrefs(nodes: readonly SimNode[]): string[] {
  return nodes.flatMap((n) => (n.t === "a" ? [n.href, ...hrefs(n.c)] : n.t === "b" || n.t === "i" || n.t === "code" ? hrefs(n.c) : []));
}

/** Назви вузлів дерева (для перевірки, що лишилися лише дозволені). */
function kinds(nodes: readonly SimNode[]): string[] {
  return nodes.flatMap((n) => (n.t === "text" || n.t === "br" ? [n.t] : [n.t, ...kinds(n.c)]));
}

describe("sanitizeSimHtml — the bot's renderer output", () => {
  it("keeps b / i / code / https links and line breaks, decodes the four named entities and numeric ones", () => {
    const nodes = sanitizeSimHtml('<b>Замовлення #1001</b>\nСтатус: <i>Оплачено</i>\n<code>DE</code> &lt;3 &amp; &quot;x&quot; &#39;y&#39; &#x1F4E6;\n<a href="https://example.com/a?b=1&amp;c=2">Відкрити</a>');
    expect(kinds(nodes)).toEqual(["b", "text", "br", "text", "i", "text", "br", "code", "text", "text", "br", "a", "text"]);
    expect(simNodesText(nodes)).toBe("Замовлення #1001\nСтатус: Оплачено\nDE <3 & \"x\" 'y' 📦\nВідкрити");
    expect(hrefs(nodes)).toEqual(["https://example.com/a?b=1&c=2"]);
  });

  it("nested formatting is kept (bounded depth)", () => {
    const nodes = sanitizeSimHtml("<b>a<i>b<code>c</code></i></b>");
    expect(nodes).toEqual([{ t: "b", c: [{ t: "text", v: "a" }, { t: "i", c: [{ t: "text", v: "b" }, { t: "code", c: [{ t: "text", v: "c" }] }] }] }]);
    const deep = sanitizeSimHtml(`${"<b>".repeat(40)}x${"</b>".repeat(40)}`);
    expect(simNodesText(deep)).toBe("x");
    let depth = 0;
    let level: readonly SimNode[] = deep;
    while (level[0] && level[0].t === "b") {
      depth++;
      level = level[0].c;
    }
    expect(depth).toBeLessThanOrEqual(8);
  });
});

describe("sanitizeSimHtml — XSS attempts", () => {
  const cases: Array<[string, string]> = [
    ["<script>alert(1)</script>ok", "ok"],
    ["<SCRIPT SRC=//evil.example/x.js></SCRIPT>ok", "ok"],
    ["<scr<script>ipt>alert(1)</script>", "<scr"],
    ['<img src=x onerror="alert(1)">ok', "ok"],
    ['<svg onload=alert(1)><circle/></svg>ok', "ok"],
    ["<style>body{display:none}</style>ok", "ok"],
    ['<iframe src="https://evil.example"></iframe>ok', "ok"],
    ['<b onmouseover="alert(1)" style="x">bold</b>', "bold"],
    ['<a href="javascript:alert(1)">click</a>', "click"],
    ['<a href="JaVaScRiPt:alert(1)">click</a>', "click"],
    ['<a href="javas&#99;ript:alert(1)">click</a>', "click"],
    ['<a href=" javascript:alert(1)">click</a>', "click"],
    ['<a href="data:text/html;base64,PHNjcmlwdD4=">click</a>', "click"],
    ['<a href="http://plain.example">click</a>', "click"],
    ['<a href="tg://resolve?domain=x">click</a>', "click"],
    ['<a href="//evil.example">click</a>', "click"],
    ['<a href="https://ok.example" onclick="alert(1)">click</a>', "click"],
    ['<a href="https://x.example/"><a href="https://y.example/">inner</a></a>', "inner"],
    ["<b><i>unclosed", "unclosed"],
    ["</b></i>stray closers", "stray closers"],
    ["&lt;script&gt;alert(1)&lt;/script&gt;", "<script>alert(1)</script>"],
    ['<a href="https://x.example/>y">text</a>', 'y">text'],
    ["<div><p>block</p></div><u>u</u><s>s</s><tg-spoiler>sp</tg-spoiler>", "blockussp"],
  ];

  for (const [input, text] of cases) {
    it(`${input.slice(0, 60)}`, () => {
      const nodes = sanitizeSimHtml(input);
      expect(simNodesText(nodes)).toBe(text);
      // Лише дозволені вузли; посилання — лише https.
      for (const k of kinds(nodes)) expect(["text", "br", "b", "i", "code", "a"]).toContain(k);
      for (const href of hrefs(nodes)) expect(href).toMatch(/^https:\/\//);
      // Виведене React: жодного виконуваного HTML.
      const html = renderToStaticMarkup(h("div", null, simTree(nodes)));
      expect(html).not.toMatch(/<script|<img|<svg|<iframe|<style|\son\w+=|javascript:|data:text/i);
    });
  }

  it("a link inside a link becomes plain text (no nested links); only the outer https link is kept", () => {
    const nodes = sanitizeSimHtml('<a href="https://x.example/">a<a href="https://y.example/">b</a>c</a>');
    expect(hrefs(nodes)).toEqual(["https://x.example/"]);
  });

  it("non-string / huge input is bounded", () => {
    expect(sanitizeSimHtml(undefined)).toEqual([]);
    expect(sanitizeSimHtml(42)).toEqual([]);
    const huge = sanitizeSimHtml("<b>x</b>".repeat(50_000));
    expect(simNodesText(huge).length).toBeLessThanOrEqual(20_000);
  });
});

/** Те саме перетворення вузлів, що в сторінці (для перевірки виведення без DOM). */
function simTree(nodes: readonly SimNode[]): ReactNode[] {
  return nodes.map((n, i) => {
    if (n.t === "text") return n.v;
    if (n.t === "br") return h("br", { key: i });
    if (n.t === "a") return h("a", { key: i, href: n.href, rel: "noopener noreferrer nofollow" }, ...simTree(n.c));
    return h(n.t, { key: i }, ...simTree(n.c));
  });
}

describe("helpers", () => {
  it("decodeEntities: only the documented named entities (T99) and valid numeric ones", () => {
    expect(decodeEntities("&lt;&gt;&amp;&quot;&apos;&#65;&#x42;")).toBe("<>&\"'AB");
    expect(decodeEntities("&nbsp;&copy;&#0;&#xD800;&#x110000;")).toBe("&nbsp;&copy;&#0;&#xD800;&#x110000;");
  });

  it("safeHttpsUrl: https only, normalized", () => {
    expect(safeHttpsUrl("https://t.me/OneTunneTestBot?start=abc")).toBe("https://t.me/OneTunneTestBot?start=abc");
    expect(safeHttpsUrl("HTTPS://Example.COM/x")).toBe("https://example.com/x");
    for (const bad of ["http://x.example", "javascript:alert(1)", "https:javascript:alert(1)", "https://", "tg://x", "https://a b.example", "https://x.example/\u0000", null, undefined]) {
      expect(safeHttpsUrl(bad as string), String(bad)).toBeNull();
    }
  });

  it("isCallbackData: 1–64 bytes of printable ASCII (T49)", () => {
    expect(isCallbackData("cfg:lang:en")).toBe(true);
    expect(isCallbackData("x".repeat(64))).toBe(true);
    for (const bad of ["", "x".repeat(65), "мова", "a b", "a\nb", 5, null]) expect(isCallbackData(bad), String(bad)).toBe(false);
  });

  it("safeContentType / safeFileName", () => {
    expect(safeContentType("application/pdf")).toBe("application/pdf");
    expect(safeContentType("Application/PDF; charset=binary")).toBe("application/pdf");
    expect(safeContentType("text/html")).toBe("application/octet-stream");
    expect(safeFileName("labels-1001.pdf")).toBe("labels-1001.pdf");
    expect(safeFileName("../../etc/passwd")).toBe("_.._etc_passwd");
    expect(safeFileName('a"<b>.pdf')).toBe("a__b_.pdf");
    expect(safeFileName("")).toBe("document");
  });
});

describe("buildChatView", () => {
  const at = new Date("2026-12-02T10:00:00Z");
  let id = 0;
  const row = (direction: "in" | "out", messageId: number, payload: Record<string, unknown>, extra: Partial<SimMessage> = {}): SimMessage => ({
    id: ++id,
    address: "sim-owner-1",
    direction,
    messageId,
    payload,
    createdAt: at,
    editedAt: null,
    deletedAt: null,
    ...extra,
  });

  it("messages, inline buttons (callback ≤ 64 bytes, https URLs only), the last reply keyboard, force-reply, answers, pressed labels", () => {
    const rows = [
      row("in", 1, { kind: "start", text: "/start •••" }),
      row("out", 2, { kind: "message", html: "<b>Меню</b>", buttons: [], replyKeyboard: { rows: [["📦 Замовлення", "❓ Допомога"]], placeholder: "Розділ" } }),
      row("out", 3, {
        kind: "message",
        html: "Мова",
        buttons: [
          [
            { text: "🇬🇧 English", callback: "cfg:lang:en" },
            { text: "bad", callback: "x".repeat(70) },
          ],
          [
            { text: "Shopify", url: "https://admin.shopify.com/x" },
            { text: "evil", url: "javascript:alert(1)" },
          ],
        ],
        replyKeyboard: null,
      }),
      row("in", 4, { kind: "callback", data: "cfg:lang:en", messageId: 3 }),
      row("out", 5, { kind: "answer", text: "Готово", alert: false }),
      row("out", 6, { kind: "message", html: "Індекс?", buttons: [], replyKeyboard: null, forceReply: { placeholder: "10115" } }),
    ];
    const view = buildChatView(rows);
    expect(view.keyboard).toEqual({ rows: [["📦 Замовлення", "❓ Допомога"]], placeholder: "Розділ" });
    expect(view.forceReply).toBe("10115");
    const lang = view.messages[2];
    expect(lang).toMatchObject({ dir: "out", kind: "message" });
    expect(lang && lang.kind === "message" ? lang.buttons : null).toEqual([
      [
        { text: "🇬🇧 English", callback: "cfg:lang:en", url: null },
        { text: "bad", callback: null, url: null },
      ],
      [
        { text: "Shopify", callback: null, url: "https://admin.shopify.com/x" },
        { text: "evil", callback: null, url: null },
      ],
    ]);
    expect(view.messages[3]).toMatchObject({ dir: "in", kind: "callback", label: "🇬🇧 English" });
    expect(view.messages[4]).toMatchObject({ dir: "out", kind: "answer", text: "Готово" });
    expect(view.messages[0]).toMatchObject({ dir: "in", kind: "text", text: "/start •••" });
  });

  it("«remove» clears the keyboard; deleted messages keep no text; documents never carry base64 to the page", () => {
    const view = buildChatView([
      row("out", 1, { kind: "message", html: "a", replyKeyboard: { rows: [["x"]] } }),
      row("out", 2, { kind: "message", html: "secret <b>data</b>", buttons: [[{ text: "y", callback: "m:m" }]] }, { deletedAt: at }),
      row("out", 3, { kind: "message", html: "bye", replyKeyboard: "remove" }),
      row("out", 4, { kind: "document", name: "label-1001.pdf", contentType: "application/pdf", size: 2048, caption: "<b>Етикетка</b>", protect: true, status: "stored", data: "JVBERi0=" }),
      row("out", 5, { kind: "document", name: "big.pdf", contentType: "application/pdf", size: 3_000_000, caption: null, protect: false, status: "too_large", data: null }),
    ]);
    expect(view.keyboard).toBeNull();
    expect(view.messages[1]).toMatchObject({ kind: "message", deleted: true, nodes: [], buttons: [] });
    expect(view.messages[3]).toMatchObject({ kind: "document", name: "label-1001.pdf", contentType: "application/pdf", size: 2048, protect: true, downloadable: true });
    expect(view.messages[4]).toMatchObject({ kind: "document", downloadable: false });
    expect(JSON.stringify(view)).not.toContain("JVBERi0=");
  });
});
