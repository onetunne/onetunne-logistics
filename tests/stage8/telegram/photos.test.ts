/**
 * Фото товарів у Telegram (комплектація): альбоми, запасне завантаження з CDN Shopify і його межі.
 *
 * - downloadShopifyPhoto: сервер завантажує ЛИШЕ https://cdn.shopify.com (точний хост, типовий порт, без облікових даних);
 *   переадресація — лише на той самий хост (≤ 2); ≤ 5 МБ (Content-Length і фактичні байти), ≤ 10 с на все (і на тіло);
 *   тип — лише image/jpeg | image/png із сигнатурою файлу; Accept просить JPEG / PNG (CDN тоді не віддає WebP / AVIF).
 * - TelegramTransport: album → один sendMediaGroup (2–10 фото, підписи HTML ≤ 1024, тихо); одне фото → sendPhoto; відмова
 *   альбому → фото по одному (fallback "singles") з паузою ≈ 1 с, адресу, яку Telegram не прийняв, сервер завантажує з CDN і
 *   надсилає файлом (multipart); fallback "none" → відмова викликачу; тайм-аут альбому → не повторюється.
 * Справжні api.telegram.org і cdn.shopify.com не викликаються: сувора підробка Bot API + модель CDN Shopify
 * (tests/stage8/telegram/fake-bot-api.ts). Дані вигадані.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTelegramClient } from "~/integrations/telegram/client.server";
import { TELEGRAM_TRANSPORT_LIMITS } from "~/integrations/telegram/limits";
import { PHOTO_DOWNLOAD_ACCEPT, allowedPhotoSource, downloadShopifyPhoto, hasImageSignature } from "~/integrations/telegram/photo-download.server";
import { logger } from "~/lib/logger.server";
import type { OutAction } from "~/modules/messenger/types";
import { TelegramTransport } from "~/modules/telegram/transport.server";
import { createFakeBotApi, createFakeShopifyCdn, shopifyCdnPhoto, type CdnBehaviour, type FakeBotApi, type FakeShopifyCdn } from "./fake-bot-api";
import { TOKEN, forbidRealFetch } from "./helpers";

const CDN = "https://cdn.shopify.com/s/files/1/0000/0001/files";
const jpg = (name: string) => `${CDN}/${name}.jpg?v=1700000000&width=800&format=pjpg`;
const png = (name: string) => `${CDN}/${name}.png?v=1700000000&width=800&format=pjpg`;
const CHAT = 700_700_001;
const ADDRESS = String(CHAT);
/** Найгірший випадок: завантажувач Telegram оголошує AVIF / WebP (його Accept не задокументовано). */
const FETCHER_ACCEPT = "image/avif,image/webp,*/*";

beforeEach(() => {
  forbidRealFetch();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------------------------------------------
// Завантаження з CDN Shopify (захист від SSRF і межі)
// ---------------------------------------------------------------------------------------------------------------

describe("downloadShopifyPhoto: only cdn.shopify.com, bounded", () => {
  it("any other address is refused without a single request (scheme, look-alike hosts, port, credentials, IPs, control characters, too long)", async () => {
    const cdn = createFakeShopifyCdn();
    for (const raw of [
      "http://cdn.shopify.com/x.jpg",
      "ftp://cdn.shopify.com/x.jpg",
      "https://cdn.shopify.com.example.invalid/x.jpg",
      "https://example.invalid/cdn.shopify.com/x.jpg",
      "https://evil.example.invalid/?u=https://cdn.shopify.com/x.jpg",
      "https://shopify.com/x.jpg",
      "https://xcdn.shopify.com/x.jpg",
      "https://cdn.shopify.com:8443/x.jpg",
      "https://user:pass@cdn.shopify.com/x.jpg",
      "https://cdn.shopify.com@example.invalid/x.jpg",
      "https://127.0.0.1/x.jpg",
      "https://[::1]/x.jpg",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/x.jpg",
      "https://cdn.shopify.com/a b.jpg",
      "https://cdn.shopify.com/a\n.jpg",
      `https://cdn.shopify.com/${"a".repeat(2001)}.jpg`,
      "/demo-images/phone-holder.svg",
      "javascript:alert(1)",
      "data:image/png;base64,iVBORw0KGgo=",
      "",
    ]) {
      expect(allowedPhotoSource(raw), raw).toBeNull();
      expect(await downloadShopifyPhoto(raw, { fetch: cdn.fetch }), raw).toEqual({ ok: false, code: "not_allowed" });
    }
    expect(cdn.requests).toEqual([]);
    expect(allowedPhotoSource("https://CDN.SHOPIFY.COM/x.jpg")?.hostname).toBe("cdn.shopify.com");
  });

  it("JPEG / PNG: one GET with Accept «image/jpeg, image/png» and no automatic redirects; the file name never repeats the URL", async () => {
    const cdn = createFakeShopifyCdn((url) => (url.pathname.endsWith(".png") ? { contentType: "image/png", size: 3_000 } : undefined));
    const a = await downloadShopifyPhoto(jpg("fictional-a"), { fetch: cdn.fetch });
    expect(a.ok).toBe(true);
    if (!a.ok) throw new Error("unreachable");
    expect([a.photo.name, a.photo.contentType, a.photo.bytes.byteLength]).toEqual(["photo.jpg", "image/jpeg", 2_000]);
    expect(hasImageSignature(a.photo.bytes, "image/jpeg")).toBe(true);
    const b = await downloadShopifyPhoto(png("fictional-b"), { fetch: cdn.fetch });
    expect(b.ok && [b.photo.name, b.photo.contentType, b.photo.bytes.byteLength]).toEqual(["photo.png", "image/png", 3_000]);
    expect(cdn.requests.map((r) => [r.host, r.method, r.redirect, r.accept])).toEqual([
      ["cdn.shopify.com", "GET", "manual", PHOTO_DOWNLOAD_ACCEPT],
      ["cdn.shopify.com", "GET", "manual", PHOTO_DOWNLOAD_ACCEPT],
    ]);
    // Accept без WebP / AVIF: модель CDN Shopify (перевірені запити) тоді віддає JPEG і для PNG-оригіналу.
    expect(PHOTO_DOWNLOAD_ACCEPT).not.toMatch(/webp|avif|\*\/\*/);
    expect(shopifyCdnPhoto(png("x"), PHOTO_DOWNLOAD_ACCEPT).contentType).toBe("image/jpeg");
    expect(shopifyCdnPhoto(png("x"), FETCHER_ACCEPT).contentType).toBe("image/avif");
  });

  it("redirects: only to cdn.shopify.com and at most 2; anything else is refused before any request to it", async () => {
    const hop = (to: string): CdnBehaviour => (url) => (url.pathname.includes("/start") ? { status: 302, location: to, size: 0 } : undefined);
    const same = createFakeShopifyCdn(hop("/s/files/1/0000/0001/files/next.jpg"));
    const ok = await downloadShopifyPhoto(`${CDN}/start.jpg`, { fetch: same.fetch });
    expect(ok.ok).toBe(true);
    expect(same.requests.map((r) => new URL(r.url).pathname)).toEqual(["/s/files/1/0000/0001/files/start.jpg", "/s/files/1/0000/0001/files/next.jpg"]);

    for (const target of ["https://example.invalid/x.jpg", "http://cdn.shopify.com/x.jpg", "https://cdn.shopify.com:8443/x.jpg", "https://169.254.169.254/latest", "javascript:alert(1)"]) {
      const cdn = createFakeShopifyCdn(hop(target));
      expect(await downloadShopifyPhoto(`${CDN}/start.jpg`, { fetch: cdn.fetch }), target).toEqual({ ok: false, code: "redirect_refused" });
      expect(cdn.hosts(), target).toEqual(["cdn.shopify.com"]);
      expect(cdn.requests, target).toHaveLength(1);
    }
    const noLocation = createFakeShopifyCdn((url) => (url.pathname.includes("/start") ? { status: 301, size: 0 } : undefined));
    expect(await downloadShopifyPhoto(`${CDN}/start.jpg`, { fetch: noLocation.fetch })).toEqual({ ok: false, code: "redirect_refused" });

    // Нескінченна переадресація в межах CDN: третя — відмова (3 запити: початковий + 2 переходи).
    const loop = createFakeShopifyCdn((url) => ({ status: 302, location: `${url.pathname}x`, size: 0 }));
    expect(await downloadShopifyPhoto(`${CDN}/loop.jpg`, { fetch: loop.fetch })).toEqual({ ok: false, code: "redirect_refused" });
    expect(loop.requests).toHaveLength(TELEGRAM_TRANSPORT_LIMITS.photoDownloadMaxRedirects + 1);
  });

  it("type and content: only image/jpeg | image/png with the matching file signature; HTTP errors refused", async () => {
    const cases: Array<[CdnBehaviour, string]> = [
      [() => ({ contentType: "image/webp" }), "content_type"],
      [() => ({ contentType: "image/avif" }), "content_type"],
      [() => ({ contentType: "image/svg+xml" }), "content_type"],
      [() => ({ contentType: "text/html; charset=utf-8", content: "html" }), "content_type"],
      [() => ({ contentType: "image/jpeg", content: "html" }), "not_image"],
      [() => ({ contentType: "image/png", content: "html" }), "not_image"],
      [() => ({ status: 404, contentType: "text/html", content: "html" }), "http_error"],
      [() => ({ status: 500, contentType: "image/jpeg" }), "http_error"],
      [() => "network", "network"],
    ];
    for (const [behaviour, code] of cases) {
      const cdn = createFakeShopifyCdn(behaviour);
      expect(await downloadShopifyPhoto(jpg("x"), { fetch: cdn.fetch }), code).toEqual({ ok: false, code });
    }
  });

  it("size: ≤ 5 MB — Content-Length over the limit is refused before reading; without Content-Length reading stops at the limit", async () => {
    const max = TELEGRAM_TRANSPORT_LIMITS.photoDownloadMaxBytes;
    expect(max).toBe(5_000_000);
    const exact = createFakeShopifyCdn(() => ({ size: max, contentLength: false }));
    const ok = await downloadShopifyPhoto(jpg("exact"), { fetch: exact.fetch });
    expect(ok.ok && ok.photo.bytes.byteLength).toBe(max);
    const declared = createFakeShopifyCdn(() => ({ size: 50 * 1024 * 1024 }));
    expect(await downloadShopifyPhoto(jpg("declared"), { fetch: declared.fetch })).toEqual({ ok: false, code: "too_large" });
    const streamed = createFakeShopifyCdn(() => ({ size: 50 * 1024 * 1024, contentLength: false }));
    expect(await downloadShopifyPhoto(jpg("streamed"), { fetch: streamed.fetch })).toEqual({ ok: false, code: "too_large" });
    const lying = createFakeShopifyCdn(() => ({ size: max + 1, contentLength: false }));
    expect(await downloadShopifyPhoto(jpg("lying"), { fetch: lying.fetch })).toEqual({ ok: false, code: "too_large" });
  });

  it("time: ≤ 10 s for everything — no response or a body that never arrives → timeout", async () => {
    expect(TELEGRAM_TRANSPORT_LIMITS.photoDownloadTimeoutMs).toBe(10_000);
    const hang = createFakeShopifyCdn(() => "hang");
    const started = Date.now();
    expect(await downloadShopifyPhoto(jpg("hang"), { fetch: hang.fetch, timeoutMs: 50 })).toEqual({ ok: false, code: "timeout" });
    const stalled = createFakeShopifyCdn(() => ({ stallBody: true }));
    expect(await downloadShopifyPhoto(jpg("stalled"), { fetch: stalled.fetch, timeoutMs: 50 })).toEqual({ ok: false, code: "timeout" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Транспорт: альбоми і запасний шлях фото
// ---------------------------------------------------------------------------------------------------------------

describe("TelegramTransport: albums and the photo upload fallback (strict fake Bot API + Shopify CDN model)", () => {
  let api: FakeBotApi;
  let cdn: FakeShopifyCdn;
  const sleep = vi.fn(async (_ms: number) => {});

  function transportWith(opts: { uploadTimeoutMs?: number } = {}) {
    const client = createTelegramClient(TOKEN, { fetch: api.fetch, timeoutMs: 100, uploadTimeoutMs: opts.uploadTimeoutMs ?? 30_000 });
    return new TelegramTransport(client, { sleep, photoFetch: cdn.fetch });
  }
  const methods = () => api.calls.map((c) => c.method);
  const failures = () => api.failures().map((c) => `${c.method}: ${c.description}`);

  beforeEach(() => {
    api = createFakeBotApi({ photoSource: (url) => shopifyCdnPhoto(url, FETCHER_ACCEPT) });
    cdn = createFakeShopifyCdn();
    sleep.mockClear();
  });

  it("album of 2–10 photos → ONE sendMediaGroup: InputMediaPhoto with HTML captions ≤ 1024, silent, protect only when asked; id of the first photo", async () => {
    const t = transportWith();
    const long = `<b>${"Дуже довга назва ".repeat(100)}</b>`;
    const ids = await t.deliver(ADDRESS, [
      { kind: "album", photos: [{ url: jpg("a"), caption: "<b>A</b> &amp; Co" }, { url: jpg("b") }, { url: jpg("c"), caption: long }], silent: true },
      { kind: "message", html: "<b>Картка</b>", buttons: [[{ text: "✋ Взяти в роботу", callback: "pk:take:x" }]] },
    ]);
    expect(methods()).toEqual(["sendMediaGroup", "sendMessage"]);
    expect(failures()).toEqual([]);
    const call = api.callsOf("sendMediaGroup")[0]!;
    expect(Object.keys(call.params).sort()).toEqual(["chat_id", "disable_notification", "media"]);
    const media = call.params.media as Array<Record<string, unknown>>;
    expect(media.map((m) => [m.type, m.media, m.parse_mode ?? null])).toEqual([
      ["photo", jpg("a"), "HTML"],
      ["photo", jpg("b"), null],
      ["photo", jpg("c"), "HTML"],
    ]);
    expect(media[0]!.caption).toBe("<b>A</b> &amp; Co");
    const shown = api.visible(CHAT);
    expect(shown.map((m) => m.kind)).toEqual(["photo", "photo", "photo", "text"]);
    expect(shown[2]!.caption!.text.length).toBeLessThanOrEqual(1024);
    expect(shown.slice(0, 3).every((m) => m.silent && !m.protect && m.inline === null)).toBe(true);
    expect(ids).toEqual([shown[0]!.messageId, shown[3]!.messageId]);
    // Після альбому — пауза перед наступним повідомленням (T128).
    expect(sleep).toHaveBeenCalledTimes(1);

    const protectedAlbum = await t.deliver(ADDRESS, [{ kind: "album", photos: [{ url: jpg("p1") }, { url: jpg("p2") }], protect: true }]);
    expect(protectedAlbum).toHaveLength(1);
    expect(api.callsOf("sendMediaGroup")[1]!.params).toMatchObject({ protect_content: true });
    expect(api.callsOf("sendMediaGroup")[1]!.params).not.toHaveProperty("disable_notification");
  });

  it("one photo → sendPhoto; more than 10 → the first 10; non-https addresses dropped; none left → nothing sent", async () => {
    const t = transportWith();
    await t.deliver(ADDRESS, [{ kind: "album", photos: [{ url: jpg("only"), caption: "Один" }], silent: true }]);
    expect(methods()).toEqual(["sendPhoto"]);
    expect(api.callsOf("sendPhoto")[0]!.params).toMatchObject({ photo: jpg("only"), caption: "Один", disable_notification: true });
    await t.deliver(ADDRESS, [{ kind: "album", photos: Array.from({ length: 12 }, (_, i) => ({ url: jpg(`n${i}`) })) }]);
    expect((api.callsOf("sendMediaGroup")[0]!.params.media as unknown[]).length).toBe(10);
    await t.deliver(ADDRESS, [{ kind: "album", photos: [{ url: "http://cdn.shopify.com/x.jpg" }, { url: "/demo-images/a.svg" }, { url: jpg("kept") }] }]);
    expect(api.calls.at(-1)).toMatchObject({ method: "sendPhoto", params: { photo: jpg("kept") } });
    const before = api.calls.length;
    expect(await t.deliver(ADDRESS, [{ kind: "album", photos: [{ url: "http://example.invalid/x.jpg" }] }])).toEqual([null]);
    expect(api.calls.length).toBe(before);
  });

  it("album refused (a PNG served as AVIF to Telegram's fetcher) → photos one by one with ≈ 1 s pauses; the refused one is downloaded from the CDN and uploaded as a file; the card still follows", async () => {
    const t = transportWith();
    const warn = vi.spyOn(logger, "warn");
    await t.deliver(ADDRESS, [
      { kind: "album", photos: [{ url: jpg("a"), caption: "A" }, { url: png("b-png"), caption: "B" }, { url: jpg("c"), caption: "C" }], silent: true },
      { kind: "message", html: "Картка" },
    ]);
    expect(failures()).toEqual(["sendMediaGroup: Bad Request: wrong type of the web page content", "sendPhoto: Bad Request: wrong type of the web page content"]);
    expect(methods()).toEqual(["sendMediaGroup", "sendPhoto", "sendPhoto", "sendPhoto", "sendPhoto", "sendMessage"]);
    const shown = api.visible(CHAT);
    expect(shown.map((m) => [m.kind, m.caption?.text ?? m.text?.text])).toEqual([
      ["photo", "A"],
      ["photo", "B"],
      ["photo", "C"],
      ["text", "Картка"],
    ]);
    // Фото B — файлом (multipart): JPEG із CDN (Accept без WebP / AVIF), підпис і тихий режим ті самі.
    expect(shown[1]!.photoUrl).toBeNull();
    expect(shown[1]!.photoUpload).toMatchObject({ name: "photo.jpg", type: "image/jpeg", size: 2_000 });
    expect(shown[1]!.silent).toBe(true);
    expect(cdn.requests.map((r) => [r.host, new URL(r.url).pathname, r.accept])).toEqual([["cdn.shopify.com", "/s/files/1/0000/0001/files/b-png.png", PHOTO_DOWNLOAD_ACCEPT]]);
    // Пауза між фото й перед карткою (3 фото → 2 паузи між ними + 1 перед карткою).
    expect(sleep).toHaveBeenCalledTimes(3);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("telegram.album_fallback");
    expect(logged).not.toMatch(/cdn\.shopify\.com|b-png|wrong type/);
  });

  it("the upload fallback is only for cdn.shopify.com: a refused photo elsewhere is skipped without any download; download / upload failures skip just that photo", async () => {
    const t = transportWith();
    api.photoSource = (url) => (url.includes("example.invalid") ? { status: 200, contentType: "image/webp" } : shopifyCdnPhoto(url, FETCHER_ACCEPT));
    const warn = vi.spyOn(logger, "warn");
    await t.deliver(ADDRESS, [{ kind: "photo", url: "https://images.example.invalid/x.png" }, { kind: "message", html: "Далі" }]);
    expect(cdn.requests).toEqual([]);
    expect(api.visible(CHAT).map((m) => m.kind)).toEqual(["text"]);

    // CDN віддає завеликий файл / не відповідає / HTML — фото пропущено, решта доходить; у журналі — лише коди.
    for (const [behaviour, code] of [
      [() => ({ size: 6_000_000 }), "too_large"],
      [() => "hang", "timeout"],
      [() => ({ contentType: "text/html", content: "html" }), "content_type"],
    ] as Array<[CdnBehaviour, string]>) {
      cdn.behaviour = behaviour;
      warn.mockClear();
      const before = api.visible(CHAT).length;
      const fast = new TelegramTransport(createTelegramClient(TOKEN, { fetch: api.fetch, timeoutMs: 100 }), { sleep, photoFetch: cdn.fetch, photoDownloadTimeoutMs: 30 });
      const ids = await fast.deliver(ADDRESS, [{ kind: "photo", url: png("refused") }, { kind: "message", html: "Картка" }]);
      expect(ids[0], code).toBeNull();
      expect(api.visible(CHAT).slice(before).map((m) => m.kind), code).toEqual(["text"]);
      expect(warn.mock.calls.find(([e]) => e === "telegram.photo_download_failed")?.[1], code).toEqual({ code });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/cdn\.shopify\.com|refused/);
    }

    // Telegram відмовив і файлу → фото пропущено (без повтору), картка доходить.
    cdn.behaviour = null;
    api.inject("sendPhoto", (p) => (typeof p.photo === "object" ? { errorCode: 400, description: "Bad Request: IMAGE_PROCESS_FAILED" } : undefined));
    const before = api.visible(CHAT).length;
    await t.deliver(ADDRESS, [{ kind: "photo", url: png("upload-refused") }, { kind: "message", html: "Картка" }]);
    expect(api.visible(CHAT).slice(before).map((m) => m.kind)).toEqual(["text"]);
    expect(warn.mock.calls.some(([e, d]) => e === "telegram.photo_upload_skipped" && JSON.stringify(d) === JSON.stringify({ code: "api_400" }))).toBe(true);
  });

  it("fallback «none» (outbox sender keeps its own progress) → the album's 400 is thrown, no single photos; album timeout → not repeated (null)", async () => {
    const t = transportWith();
    await expect(
      t.deliver(ADDRESS, [{ kind: "album", photos: [{ url: jpg("a") }, { url: png("b") }], fallback: "none" }]),
    ).rejects.toMatchObject({ code: "api_400" });
    expect(methods()).toEqual(["sendMediaGroup"]);

    const slow = transportWith({ uploadTimeoutMs: 50 });
    api.inject("sendMediaGroup", () => "hang");
    const warn = vi.spyOn(logger, "warn");
    expect(await slow.deliver(ADDRESS, [{ kind: "album", photos: [{ url: jpg("a") }, { url: jpg("b") }] }])).toEqual([null]);
    expect(api.callsOf("sendMediaGroup")).toHaveLength(2);
    expect(api.callsOf("sendPhoto")).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith("telegram.album_skipped", { code: "timeout" });
  });

  it("a single photo that times out is not downloaded or resent (Telegram may still be fetching it); 403 / 429 on an album go to the caller", async () => {
    const t = transportWith();
    api.photoSource = () => "hang";
    const ids = await t.deliver(ADDRESS, [{ kind: "photo", url: jpg("slow") }, { kind: "message", html: "Картка" }]);
    expect(ids[0]).toBeNull();
    expect(cdn.requests).toEqual([]);
    expect(api.callsOf("sendPhoto")).toHaveLength(1);

    api.photoSource = (url) => shopifyCdnPhoto(url, FETCHER_ACCEPT);
    api.inject("sendMediaGroup", () => ({ errorCode: 429, description: "Too Many Requests: retry after 30", parameters: { retry_after: 30 } }));
    await expect(t.deliver(ADDRESS, [{ kind: "album", photos: [{ url: jpg("a") }, { url: jpg("b") }] }])).rejects.toMatchObject({ code: "api_429", retryAfter: 30 });
    api.inject("sendMediaGroup", null);
    api.block(CHAT);
    const actions: OutAction[] = [{ kind: "album", photos: [{ url: jpg("a") }, { url: jpg("b") }] }];
    await expect(t.deliver(ADDRESS, actions)).rejects.toMatchObject({ code: "api_403" });
    expect(api.callsOf("sendPhoto")).toHaveLength(1);
  });
});
