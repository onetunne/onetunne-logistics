/**
 * Комплектація (пакет B): картка picking_card (render-picking.ts — чиста функція) і адреса фото (picking-photo.ts).
 * Перевіряється: фото — по одному на позицію з фото, ≤ PICKING_CARD_LIMITS.photos, підпис (назва, варіант, артикул,
 * кількість) ≤ 1024; повідомлення керування — усі позиції окремо з кількостями, комплектація, коробка, примітки; кнопки —
 * у межах каналу (≤ 8 рядків, ≤ 3 у ряду, дані ≤ 64 байти); HTML екрановано; жодних цін і персональних даних; uk і en.
 */
import { describe, expect, it } from "vitest";
import { htmlVisibleLength } from "~/integrations/telegram/html";
import { TELEGRAM_CAPABILITIES } from "~/integrations/telegram/limits";
import { PICKING_CARD_LIMITS, PICKING_CARD_PAYLOAD, type PickingCardPayload } from "~/modules/messenger/notifications/payloads";
import { renderNotification } from "~/modules/messenger/notifications/render";
import { PICKING_CAPTION_MAX, pickingItemLine, pickingPhotoCaption, pickingPhotos } from "~/modules/messenger/notifications/render-picking";
import { makeT } from "~/i18n";
import { PICKING_PHOTO_JPEG_FORMAT, PICKING_PHOTO_URL_MAX, PICKING_PHOTO_WIDTH, pickingPhotoUrl } from "~/modules/packing/picking-photo";
import { FICTIONAL_PII } from "../../stage8/notifications/helpers";

const ORDER_ID = "11111111-2222-4333-8444-555555555555";
const lineId = (i: number) => `aaaaaaaa-bbbb-4ccc-8ddd-${String(i).padStart(12, "0")}`;

function payload(over: Partial<PickingCardPayload> = {}, items = 2): PickingCardPayload {
  return PICKING_CARD_PAYLOAD.parse({
    orderId: ORDER_ID,
    orderNumber: "#T-PICK-1",
    country: "DE",
    priority: 0,
    items: Array.from({ length: items }, (_, i) => ({
      lineId: lineId(i),
      title: `Fictional holder ${i + 1}`,
      variant: i % 2 === 0 ? "BMW F30 / Чорний" : null,
      sku: `OT-FICT-${i + 1}`,
      quantity: i + 1,
      imageUrl: `https://cdn.shopify.com/s/files/1/0000/0001/files/item-${i}.jpg?width=800`,
    })),
    kit: [
      { name: "Наклейка з логотипом", quantity: 1 },
      { name: "Болти M5 (комплект)", quantity: 2 },
    ],
    box: { name: "Коробка S", code: "box_s" },
    notes: [],
    test: false,
    ...over,
  });
}

const render = (p: PickingCardPayload, locale: "uk" | "en" = "uk") => renderNotification("picking_card", [p], { locale, now: new Date("2026-12-14T10:00:00Z") });

function expectChannelCaps(buttons: ReadonlyArray<ReadonlyArray<{ text: string; callback?: string; url?: string }>>) {
  expect(buttons.length).toBeLessThanOrEqual(TELEGRAM_CAPABILITIES.maxButtonRows);
  for (const row of buttons) {
    expect(row.length).toBeLessThanOrEqual(TELEGRAM_CAPABILITIES.maxButtonsPerRow);
    for (const b of row) expect(Buffer.byteLength(b.callback ?? "", "utf8")).toBeLessThanOrEqual(TELEGRAM_CAPABILITIES.maxCallbackBytes);
  }
}

describe("picking_card rendering", () => {
  it("one photo per item with a caption (title, variant, SKU, quantity) + one control message with every item separately, kit, box and the two buttons", () => {
    const r = render(payload({ notes: ["urgent", "customer_note", "box_by_weight_only"] }));
    expect(r.photos).toHaveLength(2);
    expect(r.photos![0]).toEqual({
      url: "https://cdn.shopify.com/s/files/1/0000/0001/files/item-0.jpg?width=800",
      caption: "<b>Fictional holder 1</b>\nBMW F30 / Чорний\nАртикул: OT-FICT-1\n<b>Кількість: 1 шт.</b>",
    });
    expect(r.photos![1]!.caption).toBe("<b>Fictional holder 2</b>\nАртикул: OT-FICT-2\n<b>Кількість: 2 шт.</b>");
    expect(r.html).toContain("<b>📦 Зібрати замовлення #T-PICK-1</b>");
    expect(r.html).toContain("Країна: <b>");
    expect(r.html).toContain("⚡ Терміново");
    expect(r.html).toContain("<b>Товари — усього 3 шт.:</b>");
    expect(r.html).toContain("1. Fictional holder 1 — BMW F30 / Чорний · OT-FICT-1 — <b>× 1</b>");
    expect(r.html).toContain("2. Fictional holder 2 · OT-FICT-2 — <b>× 2</b>");
    expect(r.html).toContain("<b>Комплектація:</b>\n• Наклейка з логотипом — <b>× 1</b>\n• Болти M5 (комплект) — <b>× 2</b>");
    expect(r.html).toContain("Коробка: <b>Коробка S</b>");
    expect(r.html).toContain("📏 Коробку підібрано лише за вагою");
    expect(r.html).toContain("💬 Є коментар покупця");
    expect(r.buttons).toEqual([
      [
        { text: "✋ Взяти в роботу", callback: `pk:take:${ORDER_ID}` },
        { text: "📋 Відкрити", callback: `pk:c:${ORDER_ID}` },
      ],
    ]);
    expectChannelCaps(r.buttons!);
  });

  it("at most PICKING_CARD_LIMITS.photos photos (items without a photo are skipped); every item is still listed in the message", () => {
    const many = payload({}, 12);
    const withGap = { ...many, items: many.items.map((i, n) => (n === 0 ? { ...i, imageUrl: null } : i)) };
    const r = render(withGap);
    expect(PICKING_CARD_LIMITS.photos).toBe(10);
    expect(r.photos).toHaveLength(10);
    expect(r.photos![0]!.caption).toContain("Fictional holder 2");
    for (let i = 1; i <= 12; i++) expect(r.html).toContain(`${i}. Fictional holder ${i}`);
    // 11 позицій із фото, показано 10 — підказка, що решта в застосунку (аудит Telegram).
    expect(r.html).toContain("📷 Фото — перші 10 з 11 позицій; решта — у застосунку");
    expect(render(payload({}, 10)).html).not.toContain("📷 Фото — перші");
    // Без фото — поле photos відсутнє (відправник надсилає лише текст).
    expect(render({ ...many, items: many.items.map((i) => ({ ...i, imageUrl: null })) }).photos).toBeUndefined();
  });

  it("more lines than the card holds: «… and N more» and the total counts every unit (audit finding)", () => {
    const capped = payload({ omittedLines: 5, omittedUnits: 7 }, PICKING_CARD_LIMITS.items);
    const units = capped.items.reduce((s, i) => s + i.quantity, 0) + 7;
    const r = render(capped);
    expect(r.html).toContain(`Товари — усього ${units} шт.:`);
    expect(r.html).toContain("… та ще 5 поз. — повний перелік у застосунку");
    expect(render(capped, "en").html).toContain("… and 5 more lines — the full list is in the app");
    // Звичайна картка — без полів і без рядка «ще».
    const plain = payload();
    expect("omittedLines" in plain).toBe(false);
    expect(render(plain).html).not.toContain("та ще");
  });

  it("captions stay ≤ 1024 even for maximal catalog texts; HTML is escaped everywhere", () => {
    const long = "Ж".repeat(PICKING_CARD_LIMITS.text);
    const p = payload({
      items: [
        { lineId: lineId(1), title: long, variant: long, sku: "S".repeat(80), quantity: 10_000, imageUrl: "https://cdn.shopify.com/a.jpg" },
        { lineId: lineId(2), title: "<script>alert(1)</script> & Co", variant: "<b>x</b>", sku: "<i>", quantity: 1, imageUrl: "https://cdn.shopify.com/b.jpg" },
      ],
      kit: [{ name: "<kit & co>", quantity: 1 }],
      box: { name: "<box>", code: null },
    });
    const r = render(p);
    for (const photo of r.photos!) {
      expect(photo.caption.length).toBeLessThanOrEqual(PICKING_CAPTION_MAX);
      expect(htmlVisibleLength(photo.caption)).toBeLessThanOrEqual(TELEGRAM_CAPABILITIES.maxCaptionLength);
    }
    expect(r.photos![0]!.caption).toContain("Кількість: 10000 шт.");
    const all = [r.html, ...r.photos!.map((x) => x.caption)].join("\n");
    expect(all).not.toContain("<script>");
    expect(all).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; Co");
    expect(r.html).toContain("&lt;kit &amp; co&gt;");
    expect(r.html).toContain("<b>&lt;box&gt;</b>");
    expect(r.html.length).toBeLessThanOrEqual(TELEGRAM_CAPABILITIES.maxTextLength * 3);
  });

  it("no prices and no personal data (the payload has none: strict schema); test order and English texts", () => {
    const r = render(payload({ test: true, priority: 1, notes: ["high_priority", "no_box_fits", "shopify_lines_pending"], box: null }), "en");
    expect(r.html).toContain("<b>📦 Pick order #T-PICK-1</b>");
    expect(r.html).toContain("🧪 Shopify test order");
    expect(r.html).toContain("❗ High priority");
    expect(r.html).toContain("Box: not determined");
    expect(r.html).toContain("<b>Notes:</b>");
    expect(r.photos![0]!.caption).toContain("SKU: OT-FICT-1");
    expect(r.photos![0]!.caption).toContain("Quantity: 1 pcs");
    expect(r.buttons![0]!.map((b) => b.text)).toEqual(["✋ Take", "📋 Open"]);
    const all = [r.html, ...r.photos!.map((x) => x.caption), JSON.stringify(r.buttons)].join("\n");
    for (const value of Object.values(FICTIONAL_PII)) expect(all).not.toContain(value);
    expect(all).not.toMatch(/€|EUR|UAH|₴|\d+[.,]\d{2}\b/);
  });

  it("helpers: item line and photo list keep each item separate", () => {
    const t = makeT("uk");
    const p = payload({}, 3);
    expect(pickingItemLine(t, p.items[2]!, 2)).toBe("3. Fictional holder 3 — BMW F30 / Чорний · OT-FICT-3 — <b>× 3</b>");
    expect(pickingPhotos(t, p.items).map((x) => x.url)).toEqual(p.items.map((i) => i.imageUrl));
    expect(pickingPhotoCaption(t, { ...p.items[0]!, variant: null, sku: null })).toBe("<b>Fictional holder 1</b>\n<b>Кількість: 1 шт.</b>");
  });
});

describe("pickingPhotoUrl (Telegram downloads the photo by URL itself)", () => {
  it("cdn.shopify.com → a smaller image (width=800, replacing any width); other https hosts unchanged", () => {
    expect(PICKING_PHOTO_WIDTH).toBe(800);
    const a = new URL(pickingPhotoUrl("https://cdn.shopify.com/s/files/1/0000/0001/products/x.jpg?v=1700000000")!);
    expect([a.hostname, a.pathname, a.searchParams.get("v"), a.searchParams.get("width")]).toEqual(["cdn.shopify.com", "/s/files/1/0000/0001/products/x.jpg", "1700000000", "800"]);
    const b = new URL(pickingPhotoUrl("https://CDN.SHOPIFY.COM/x.jpg?width=4000")!);
    expect(b.searchParams.getAll("width")).toEqual(["800"]);
    expect(pickingPhotoUrl("https://images.example.invalid/p.png?x=1")).toBe("https://images.example.invalid/p.png?x=1");
  });

  // CDN Shopify обирає формат за Accept завантажувача (WebP / AVIF, якщо їх оголошено); Telegram гарантує лише JPEG.
  // Документація Shopify (image_url, format): «Shopify can do only the following conversions: png to jpg, png to pjpg,
  // jpg to pjpg» — тож format=pjpg просимо для JPEG- і PNG-оригіналів; WebP / GIF / інші хости — без format.
  it("JPEG and PNG originals on cdn.shopify.com get width=800 and format=pjpg (documented jpg/png → pjpg); WebP / GIF / no extension — width only; other hosts untouched; idempotent", () => {
    expect(PICKING_PHOTO_JPEG_FORMAT).toBe("pjpg");
    for (const raw of [
      "https://cdn.shopify.com/s/files/1/0000/0001/products/x.jpg?v=1700000000",
      "https://cdn.shopify.com/s/files/1/0000/0001/files/Y.JPEG",
      "https://cdn.shopify.com/x.jpg?format=webp",
      "https://cdn.shopify.com/s/files/1/0000/0001/files/p.png?v=2",
      "https://cdn.shopify.com/s/files/1/0000/0001/files/P.PNG?width=4000&format=jpg",
    ]) {
      const u = new URL(pickingPhotoUrl(raw)!);
      expect([u.searchParams.getAll("width"), u.searchParams.getAll("format")], raw).toEqual([["800"], ["pjpg"]]);
      expect(pickingPhotoUrl(u.href), raw).toBe(u.href);
    }
    expect(pickingPhotoUrl("https://cdn.shopify.com/s/files/1/0000/0001/products/x.jpg?v=1700000000")).toBe(
      "https://cdn.shopify.com/s/files/1/0000/0001/products/x.jpg?v=1700000000&width=800&format=pjpg",
    );
    expect(pickingPhotoUrl("https://cdn.shopify.com/s/files/1/0000/0001/files/p.png?v=2")).toBe(
      "https://cdn.shopify.com/s/files/1/0000/0001/files/p.png?v=2&width=800&format=pjpg",
    );
    // WebP / GIF / AVIF / без розширення: перетворення в JPEG не задокументовано — лише width (формат лишається за CDN).
    for (const raw of ["https://cdn.shopify.com/s/files/1/x.webp?v=3", "https://cdn.shopify.com/s/files/1/x.gif", "https://cdn.shopify.com/s/files/1/x.avif", "https://cdn.shopify.com/s/files/1/x"]) {
      const u = new URL(pickingPhotoUrl(raw)!);
      expect([u.searchParams.get("width"), u.searchParams.get("format")], raw).toEqual(["800", null]);
    }
    // Інші хости (зокрема схожі на CDN Shopify) — як є.
    for (const raw of ["https://images.example.invalid/p.jpg", "https://images.example.invalid/p.png?x=1", "https://cdn.shopify.com.example.invalid/p.png", "https://shopify.com/p.jpg"]) {
      expect(pickingPhotoUrl(raw), raw).toBe(raw);
    }
  });

  it("not https, relative demo images, credentials, spaces / control characters, too long → null (caption only)", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "/demo-images/phone-holder.svg",
      "http://cdn.shopify.com/x.jpg",
      "ftp://cdn.shopify.com/x.jpg",
      "javascript:alert(1)",
      "https://user:pass@cdn.shopify.com/x.jpg",
      "https://cdn.shopify.com/a b.jpg",
      'https://cdn.shopify.com/a".jpg',
      "https://cdn.shopify.com/a\n.jpg",
      `https://cdn.shopify.com/${"a".repeat(PICKING_PHOTO_URL_MAX)}.jpg`,
    ]) {
      expect(pickingPhotoUrl(bad), String(bad)).toBeNull();
    }
  });
});
