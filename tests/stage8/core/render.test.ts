/**
 * Етап 8 (S8-1A): помічники відображення бота (docs/stage8-design.md §5.6, §7) — чисті функції: екранування HTML,
 * картки, кнопки в межах каналу, сторінки «‹ ›», маскування персональних даних для режиму "off", дати за Києвом.
 */
import { describe, expect, it } from "vitest";
import { makeT } from "~/i18n";
import { decodeRoute, utf8Bytes } from "~/modules/messenger/callbacks";
import {
  backButton,
  card,
  esc,
  fitButtonRows,
  formatDateKyiv,
  hideButton,
  kv,
  last4,
  layoutButtons,
  link,
  maskPhone,
  maskPostal,
  maskText,
  pageLabel,
  pagerRow,
  paginate,
  parsePage,
  personalValue,
  respond,
  separateReplyKeyboards,
  truncate,
  urlButton,
} from "~/modules/messenger/render";
import { SIMULATOR_CAPS } from "~/modules/messenger/simulator/transport.server";
import type { OutButton } from "~/modules/messenger/types";

const t = makeT("uk");
const btn = (n: number): OutButton[] => Array.from({ length: n }, (_, i) => ({ text: `b${i}`, callback: `m:m` }));

describe("messenger render helpers", () => {
  it("escapes & < > \" and builds cards / key-value lines from escaped parts", () => {
    expect(esc(`<b>"Tom & Jerry"</b>`)).toBe("&lt;b&gt;&quot;Tom &amp; Jerry&quot;&lt;/b&gt;");
    expect(esc(null)).toBe("");
    expect(kv("Індекс", "<10115>")).toBe("Індекс: <b>&lt;10115&gt;</b>");
    expect(kv("Порожньо", "")).toBe("Порожньо: <b>—</b>");
    expect(card("Замовлення <#1001>", [kv("Статус", "paid"), null, false, "", "<i>x</i>"])).toBe("<b>Замовлення &lt;#1001&gt;</b>\nСтатус: <b>paid</b>\n<i>x</i>");
    expect(link("https://example.invalid/app?a=1&b=2", "Відкрити")).toBe('<a href="https://example.invalid/app?a=1&amp;b=2">Відкрити</a>');
    expect(link("javascript:alert(1)", "x<y")).toBe("x&lt;y");
    expect(truncate("абвгдеє", 4)).toBe("абв…");
    expect(truncate("abc", 4)).toBe("abc");
    expect(() => urlButton("x", "http://example.invalid")).toThrow();
  });

  it("buttons stay within the channel limits (rows × columns); the last (navigation) row is kept", () => {
    expect(layoutButtons(btn(5), SIMULATOR_CAPS, 2).map((r) => r.length)).toEqual([2, 2, 1]);
    expect(layoutButtons(btn(40), SIMULATOR_CAPS, 3)).toHaveLength(SIMULATOR_CAPS.maxButtonRows);
    const rows = fitButtonRows([btn(7), ...Array.from({ length: 10 }, () => btn(1)), [{ text: "back", callback: "m:m" }]], SIMULATOR_CAPS);
    expect(rows).toHaveLength(SIMULATOR_CAPS.maxButtonRows);
    expect(rows.every((r) => r.length <= SIMULATOR_CAPS.maxButtonsPerRow)).toBe(true);
    expect(rows.at(-1)).toEqual([{ text: "back", callback: "m:m" }]);
    expect(backButton(t)).toEqual({ text: "⬅️ Назад", callback: "m:m" });
    expect(decodeRoute(hideButton(t).callback!)).toEqual({ ns: "m", verb: "hide", args: [] });
  });

  it("lists: pages of listPageSize, clamped page numbers, «‹ ›» routes with the page as the last argument (≤ 64 bytes)", () => {
    const all = Array.from({ length: 23 }, (_, i) => i);
    expect(paginate(all, 0)).toMatchObject({ items: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], page: 0, pageCount: 3, total: 23, pageSize: 10 });
    expect(paginate(all, 99).items).toEqual([20, 21, 22]);
    expect(paginate([], 3)).toMatchObject({ items: [], page: 0, pageCount: 1 });
    expect(parsePage("2")).toBe(2);
    expect(parsePage("-1")).toBe(0);
    expect(parsePage(undefined)).toBe(0);
    expect(pageLabel(t, 1, 3)).toBe("Сторінка 2 з 3");
    expect(pageLabel(t, 0, 1)).toBe("");
    const route = { ns: "o", verb: "ctry", args: ["DE"] };
    expect(pagerRow(t, route, 0, 3)).toEqual([{ text: "›", callback: "o:ctry:DE:1" }]);
    expect(pagerRow(t, route, 1, 3)).toEqual([
      { text: "‹", callback: "o:ctry:DE:0" },
      { text: "›", callback: "o:ctry:DE:2" },
    ]);
    expect(pagerRow(t, route, 2, 3)).toEqual([{ text: "‹", callback: "o:ctry:DE:1" }]);
    expect(pagerRow(t, route, 0, 1)).toEqual([]);
    for (const b of pagerRow(t, { ns: "o", verb: "c", args: ["0b5f1c9e-3d7a-4e21-9c4b-7f2a6d8e1a01"] }, 5, 9)) expect(utf8Bytes(b.callback!)).toBeLessThanOrEqual(64);
  });

  it("personal data for mode «off»: postal «10•••», phone «+38•••••12», last 4 of a waybill, first letter of text", () => {
    expect(maskPostal("10115")).toBe("10•••");
    expect(maskPostal(" 1 ")).toBe("•••");
    expect(maskPostal(null)).toBe("—");
    expect(maskPhone("+380 50 123 45 12")).toBe("+38•••••12");
    expect(maskPhone("0501234512")).toBe("05•••••12");
    expect(maskPhone("123")).toBe("•••");
    expect(last4("20450012345678")).toBe("•••5678");
    expect(last4("1234")).toBe("•••");
    expect(maskText("Київ")).toBe("К•••");
    expect(maskText("")).toBe("—");
    expect(personalValue("off", "10115", maskPostal)).toBe("10•••");
    expect(personalValue("on_request", "10115", maskPostal)).toBe("10115");
    expect(personalValue("on_request", " ", maskPostal)).toBe("—");
  });

  it("dates are shown in Europe/Kyiv; navigation replies edit the pressed message when the channel can", () => {
    expect(formatDateKyiv(new Date("2026-12-02T22:30:00Z"), "uk")).toBe("03.12.2026, 00:30");
    expect(formatDateKyiv(null, "en")).toBe("—");
    const journal = { action: "o.m", outcome: "ok" as const };
    const cb = { event: { kind: "callback" as const, data: "o:m", callbackId: "c", messageId: 7 }, messageId: 7, caps: SIMULATOR_CAPS };
    expect(respond(cb, "x", [btn(1)], journal).actions[0]).toMatchObject({ kind: "edit", messageId: 7 });
    expect(respond({ ...cb, caps: { ...SIMULATOR_CAPS, supportsEdit: false } }, "x", undefined, journal).actions[0]).toEqual({ kind: "message", html: "x" });
    expect(respond({ event: { kind: "text", text: "1" }, messageId: null, caps: SIMULATOR_CAPS }, "x", [], journal).actions[0]).toEqual({ kind: "message", html: "x" });
  });

  it("a message with the persistent keyboard AND inline buttons / force-reply is split: keyboard first, then the original", () => {
    const texts = { shown: "menu <below>", removed: "keyboard removed" };
    const both = { kind: "message" as const, html: "card", buttons: [btn(1)], replyKeyboard: { rows: [["a"]] }, confirmationId: "c1", protect: true, silent: true };
    expect(separateReplyKeyboards([both], texts)).toEqual([
      { kind: "message", html: "menu &lt;below&gt;", replyKeyboard: { rows: [["a"]] }, silent: true },
      { kind: "message", html: "card", buttons: [btn(1)], confirmationId: "c1", protect: true, silent: true },
    ]);
    const remove = { kind: "message" as const, html: "ask", forceReply: { placeholder: "10115" }, replyKeyboard: "remove" as const };
    expect(separateReplyKeyboards([remove], texts)).toEqual([
      { kind: "message", html: "keyboard removed", replyKeyboard: "remove" },
      { kind: "message", html: "ask", forceReply: { placeholder: "10115" } },
    ]);
    // Одна розмітка — без змін.
    const single = [{ kind: "message" as const, html: "menu", replyKeyboard: { rows: [["a"]] } }, { kind: "message" as const, html: "x", buttons: [btn(1)] }, { kind: "message" as const, html: "y", replyKeyboard: { rows: [["a"]] }, buttons: [] }];
    expect(separateReplyKeyboards(single, texts)).toEqual(single);
  });
});
