/**
 * Комплектація (пакет B): фото в Telegram наскрізно — клієнт Bot API (sendPhoto, підроблений fetch), транспорт Telegram
 * (OutAction "photo" → sendPhoto), транспорт симулятора (рядок "photo" у messenger_sim_messages) і подання чату симулятора.
 * Справжній api.telegram.org НЕ викликається (глобальний fetch — заглушка, що падає); токен вигаданий і не з'являється в
 * жодній помилці.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TELEGRAM_API_BASE, TelegramApiError, createTelegramClient, type FetchLike } from "~/integrations/telegram/client.server";
import { htmlVisibleLength } from "~/integrations/telegram/html";
import { listSimMessages } from "~/modules/messenger/simulator/chat.server";
import { SIMULATOR_CAPS, SimulatorTransport } from "~/modules/messenger/simulator/transport.server";
import type { OutAction } from "~/modules/messenger/types";
import { TelegramTransport } from "~/modules/telegram/transport.server";
import { buildChatView } from "~/pages/telegram-simulator";
import { createTestEnv, type TestEnv } from "../../helpers";
import { TOKEN, TOKEN_SECRET_PART, apiError, apiFailure, apiOk, fakeClient, forbidRealFetch, sentMessage } from "../../stage8/telegram/helpers";

const PHOTO = "https://cdn.shopify.com/s/files/1/0000/0001/files/fictional.jpg?width=800";

function recordingFetch(respond: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init: init ?? {} });
    return respond(url, init ?? {});
  };
  return { fetch, calls };
}

function expectNoToken(e: unknown) {
  for (const text of [String(e), (e as Error).message ?? "", (e as Error).stack ?? "", JSON.stringify(e)]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(TOKEN_SECRET_PART);
  }
}

beforeEach(() => forbidRealFetch());
afterEach(() => vi.unstubAllGlobals());

describe("Telegram client: sendPhoto", () => {
  it("POST JSON to <base>/bot<token>/sendPhoto with the https URL, HTML caption, protect_content, silent and inline keyboard", async () => {
    const { fetch, calls } = recordingFetch(() => apiOk(sentMessage(41)));
    const client = createTelegramClient(TOKEN, { fetch });
    const msg = await client.sendPhoto({
      chat_id: 111,
      photo: PHOTO,
      caption: "<b>Fictional holder</b>\nАртикул: OT-1",
      parse_mode: "HTML",
      protect_content: true,
      disable_notification: true,
      reply_markup: { inline_keyboard: [[{ text: "✋ Взяти в роботу", callback_data: "pk:take:x" }]] },
    });
    expect(msg.message_id).toBe(41);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${TELEGRAM_API_BASE}/bot${TOKEN}/sendPhoto`);
    expect(calls[0]!.init.method).toBe("POST");
    expect((calls[0]!.init.headers as Record<string, string>)["Content-Type"]).toMatch(/^application\/json/);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      chat_id: 111,
      photo: PHOTO,
      caption: "<b>Fictional holder</b>\nАртикул: OT-1",
      parse_mode: "HTML",
      protect_content: true,
      disable_notification: true,
      reply_markup: { inline_keyboard: [[{ text: "✋ Взяти в роботу", callback_data: "pk:take:x" }]] },
    });
  });

  it("only https:// photo URLs: anything else is refused before any request (no token in the error)", async () => {
    const { fetch, calls } = recordingFetch(() => apiOk(sentMessage(1)));
    const client = createTelegramClient(TOKEN, { fetch });
    for (const bad of ["http://cdn.shopify.com/a.jpg", "/demo-images/a.svg", "https://cdn.shopify.com/a b.jpg", "file:///etc/passwd"]) {
      let error: unknown = null;
      try {
        await client.sendPhoto({ chat_id: 1, photo: bad });
      } catch (e) {
        error = e;
      }
      expect(error, bad).toBeInstanceOf(Error);
      expectNoToken(error);
    }
    expect(calls).toHaveLength(0);
  });

  it("429 → TelegramApiError with retryAfter; a rejected URL (400) → api_400; the token never appears", async () => {
    const flood = createTelegramClient(TOKEN, { fetch: recordingFetch(() => apiError(429, "Too Many Requests: retry after 9", { retry_after: 9 })).fetch });
    const e429 = await flood.sendPhoto({ chat_id: 1, photo: PHOTO }).catch((e: unknown) => e);
    expect(e429).toBeInstanceOf(TelegramApiError);
    expect(e429).toMatchObject({ code: "api_429", retryAfter: 9, method: "sendPhoto" });
    expectNoToken(e429);
    const bad = createTelegramClient(TOKEN, { fetch: recordingFetch(() => apiError(400, "Bad Request: wrong file identifier/HTTP URL specified")).fetch });
    const e400 = await bad.sendPhoto({ chat_id: 1, photo: PHOTO }).catch((e: unknown) => e);
    expect(e400).toMatchObject({ code: "api_400", method: "sendPhoto" });
    expectNoToken(e400);
  });
});

describe("TelegramTransport: photo", () => {
  const sleep = vi.fn(async (_ms: number) => {});

  it("photo → sendPhoto: caption HTML ≤ 1024, silent → disable_notification, protect → protect_content, buttons → inline keyboard; id returned", async () => {
    const fake = fakeClient();
    const t = new TelegramTransport(fake.client, { sleep });
    const caption = `<b>Fictional holder</b>\n${"Ж".repeat(1500)}`;
    const ids = await t.deliver("111222333", [
      { kind: "photo", url: PHOTO, caption, silent: true, protect: true, buttons: [[{ text: "📋 Відкрити", callback: "pk:c:x" }]] },
      { kind: "photo", url: PHOTO },
    ]);
    expect(ids).toEqual([101, 102]);
    expect(fake.calls.map((c) => c.method)).toEqual(["sendPhoto", "sendPhoto"]);
    const p = fake.calls[0]!.params as Record<string, unknown>;
    expect(p).toMatchObject({ chat_id: 111222333, photo: PHOTO, parse_mode: "HTML", disable_notification: true, protect_content: true });
    expect(htmlVisibleLength(String(p.caption))).toBeLessThanOrEqual(1024);
    expect(String(p.caption).startsWith("<b>Fictional holder</b>")).toBe(true);
    expect(p.reply_markup).toEqual({ inline_keyboard: [[{ text: "📋 Відкрити", callback_data: "pk:c:x" }]] });
    expect(Object.keys(fake.calls[1]!.params as object).sort()).toEqual(["chat_id", "photo"]);
  });

  it("429 with retry_after ≤ 5 s → one retry; a longer wait is left to the outbox (rethrown)", async () => {
    const fake = fakeClient({ sendPhoto: (_p, n) => { if (n === 1) throw apiFailure("api_429", "Too Many Requests", 2); return sentMessage(77); } });
    const t = new TelegramTransport(fake.client, { sleep });
    expect(await t.deliver("111222333", [{ kind: "photo", url: PHOTO }])).toEqual([77]);
    expect(fake.calls).toHaveLength(2);
    const slow = fakeClient({ sendPhoto: () => { throw apiFailure("api_429", "Too Many Requests", 30); } });
    await expect(new TelegramTransport(slow.client, { sleep }).deliver("111222333", [{ kind: "photo", url: PHOTO }])).rejects.toMatchObject({ code: "api_429", retryAfter: 30 });
  });

  // Регресія: фото, яке Telegram не зміг завантажити (400) або тайм-аут, кидало помилку з deliver і обривало решту дій —
  // у «📷 Фото товарів» губилися наступні фото й копія картки з кнопками.
  it("a photo Telegram cannot fetch (400: wrong file identifier / failed to get HTTP URL content / wrong type, or a timeout) is skipped: null, only the code is logged, the next actions are delivered", async () => {
    const descriptions = [
      "Bad Request: wrong file identifier/HTTP URL specified",
      "Bad Request: failed to get HTTP URL content",
      "Bad Request: wrong type of the web page content",
    ];
    const fake = fakeClient({
      sendPhoto: (_p, n) => {
        if (n <= 3) throw apiFailure("api_400", descriptions[n - 1]!);
        if (n === 4) throw apiFailure("timeout");
        return sentMessage(90 + n);
      },
    });
    const { logger } = await import("~/lib/logger.server");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const t = new TelegramTransport(fake.client, { sleep });
      const photos = Array.from({ length: 5 }, (): OutAction => ({ kind: "photo", url: PHOTO, caption: "<b>x</b>", silent: true }));
      const ids = await t.deliver("111222333", [...photos, { kind: "message", html: "<b>Картка</b>", buttons: [[{ text: "✋ Взяти в роботу", callback: "pk:take:x" }]] }]);
      expect(ids).toEqual([null, null, null, null, 95, 101]);
      expect(fake.calls.map((c) => c.method)).toEqual(["sendPhoto", "sendPhoto", "sendPhoto", "sendPhoto", "sendPhoto", "sendMessage"]);
      expect(warn.mock.calls.filter(([e]) => e === "telegram.photo_skipped").map(([, d]) => d)).toEqual([{ code: "api_400" }, { code: "api_400" }, { code: "api_400" }, { code: "timeout" }]);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/cdn\.shopify|wrong|HTTP URL/);
    } finally {
      warn.mockRestore();
    }
  });

  it("chat-level failures on a photo (403 blocked, network) are still thrown to the caller", async () => {
    const blocked = fakeClient({ sendPhoto: () => { throw apiFailure("api_403", "Forbidden: bot was blocked by the user"); } });
    await expect(new TelegramTransport(blocked.client, { sleep }).deliver("111222333", [{ kind: "photo", url: PHOTO }, { kind: "message", html: "x" }])).rejects.toMatchObject({ code: "api_403" });
    expect(blocked.calls.map((c) => c.method)).toEqual(["sendPhoto"]);
    const offline = fakeClient({ sendPhoto: () => { throw apiFailure("network"); } });
    await expect(new TelegramTransport(offline.client, { sleep }).deliver("111222333", [{ kind: "photo", url: PHOTO }])).rejects.toMatchObject({ code: "network" });
  });
});

describe("simulator: photos", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  it("stores a photo row (https URL, caption ≤ the channel limit, silent / protect); a non-https URL is not stored (caption only)", async () => {
    const t = new SimulatorTransport(env.handle.db, { now: () => new Date("2026-12-14T09:00:00Z") });
    const ids = await t.deliver("sim-photo-1", [
      { kind: "photo", url: PHOTO, caption: `<b>Holder</b> ${"x".repeat(2000)}`, silent: true, buttons: [[{ text: "📋 Відкрити", callback: "pk:c:x" }]] },
      { kind: "photo", url: "http://cdn.shopify.com/a.jpg", caption: "Insecure" },
      { kind: "photo", url: "/demo-images/phone-holder.svg" },
    ]);
    expect(ids.every((id) => typeof id === "number")).toBe(true);
    const rows = await listSimMessages(env.handle.db, "sim-photo-1");
    const payloads = rows.map((r) => r.payload as Record<string, unknown>);
    expect(payloads[0]).toMatchObject({ kind: "photo", url: PHOTO, silent: true, protect: false, buttons: [[{ text: "📋 Відкрити", callback: "pk:c:x" }]] });
    expect(Array.from(String(payloads[0]!.caption)).length).toBe(SIMULATOR_CAPS.maxCaptionLength);
    expect(payloads[1]).toMatchObject({ kind: "photo", url: null, caption: "Insecure" });
    expect(payloads[2]).toMatchObject({ kind: "photo", url: null, caption: null });

    // Подання чату: фото з адресою https, підпис — безпечні вузли; кнопки під фото; видалене — без адреси й підпису.
    const view = buildChatView(rows);
    const photos = view.messages.filter((m) => m.kind === "photo");
    expect(photos).toHaveLength(3);
    const first = photos[0]!;
    if (first.kind !== "photo") throw new Error("photo expected");
    expect(first.url).toBe(PHOTO);
    expect(first.buttons.flat().map((b) => b.callback)).toEqual(["pk:c:x"]);
    expect(JSON.stringify(first.caption)).toContain("Holder");
    expect(photos[1]!.kind === "photo" && photos[1]!.url).toBeNull();

    await t.deliver("sim-photo-1", [{ kind: "delete", messageId: rows[0]!.messageId }]);
    const after = buildChatView(await listSimMessages(env.handle.db, "sim-photo-1")).messages.find((m) => m.messageId === rows[0]!.messageId)!;
    expect(after).toMatchObject({ kind: "photo", url: null, caption: [], deleted: true });
    const [raw] = (await listSimMessages(env.handle.db, "sim-photo-1")).filter((r) => r.messageId === rows[0]!.messageId);
    expect(raw!.payload).toMatchObject({ url: null, caption: null });
  });
});
