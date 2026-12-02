/**
 * Етап 8 (S8-1B): клієнт Telegram Bot API — docs/stage8-design.md §5.1, §6 (факти T1–T6, T61, T62, T80).
 * Підроблений fetch: форма JSON-запиту, multipart для sendDocument, відображення помилок у коди, 429 → retryAfter,
 * тайм-аути, політика одного повтору; токен НІКОЛИ не потрапляє в message / stack / JSON помилки.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TELEGRAM_API_BASE,
  TelegramApiError,
  createTelegramClient,
  maskBotToken,
  withFloodRetry,
  type FetchLike,
} from "~/integrations/telegram/client.server";
import { TOKEN, TOKEN_SECRET_PART, apiError, apiOk, forbidRealFetch, sentMessage } from "./helpers";

interface Recorded {
  url: string;
  init: RequestInit;
}

function recordingFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init: init ?? {} });
    return respond(url, init ?? {});
  };
  return { fetch, calls };
}

/** fetch, що відповідає лише після скасування (для тайм-ауту) або після delayMs. */
function slowFetch(delayMs: number, response: () => Response): FetchLike {
  return (_url, init) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(response()), delayMs);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
      });
    });
}

/** Усі текстові подання помилки — жодне не містить токена. */
function expectNoToken(e: unknown) {
  expect(e).toBeInstanceOf(TelegramApiError);
  const err = e as TelegramApiError;
  for (const text of [err.message, err.stack ?? "", JSON.stringify(err), String(err), err.description ?? ""]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(TOKEN_SECRET_PART);
    expect(text).not.toContain(TELEGRAM_API_BASE);
  }
}

async function caught(p: Promise<unknown>): Promise<TelegramApiError> {
  try {
    await p;
  } catch (e) {
    expectNoToken(e);
    return e as TelegramApiError;
  }
  throw new Error("expected a TelegramApiError");
}

beforeEach(() => forbidRealFetch());
afterEach(() => vi.unstubAllGlobals());

describe("Telegram client: requests", () => {
  it("sends JSON POST to https://api.telegram.org/bot<token>/<method> (T1, T2) without undefined fields", async () => {
    const { fetch, calls } = recordingFetch(() => apiOk(sentMessage(5)));
    const client = createTelegramClient(TOKEN, { fetch });
    const msg = await client.sendMessage({
      chat_id: 111,
      text: "<b>#1001</b>",
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      protect_content: true,
      reply_markup: { inline_keyboard: [[{ text: "OK", callback_data: "o:c:1" }]] },
    });
    expect(msg.message_id).toBe(5);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${TELEGRAM_API_BASE}/bot${TOKEN}/sendMessage`);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.redirect).toBe("error");
    expect((calls[0]!.init.headers as Record<string, string>)["Content-Type"]).toMatch(/^application\/json/);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      chat_id: 111,
      text: "<b>#1001</b>",
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      protect_content: true,
      reply_markup: { inline_keyboard: [[{ text: "OK", callback_data: "o:c:1" }]] },
    });
  });

  it("getMe returns BotFullInfo fields we use; setWebhook / deleteWebhook / getWebhookInfo bodies", async () => {
    const { fetch, calls } = recordingFetch((url) => {
      if (url.endsWith("/getMe")) return apiOk({ id: 7, is_bot: true, first_name: "Bot", username: "OneTunneTestBot", can_join_groups: false, extra: 1 });
      if (url.endsWith("/getWebhookInfo")) return apiOk({ url: "https://x.example/telegram/webhook", has_custom_certificate: false, pending_update_count: 3, last_error_date: 1_764_700_000, last_error_message: "Wrong response" });
      return apiOk(true);
    });
    const client = createTelegramClient(TOKEN, { fetch });
    expect(await client.getMe()).toEqual({ id: 7, is_bot: true, first_name: "Bot", username: "OneTunneTestBot", can_join_groups: false });
    expect(await client.setWebhook({ url: "https://x.example/telegram/webhook", secret_token: "s", allowed_updates: ["message"], max_connections: 4, drop_pending_updates: true })).toBe(true);
    expect(await client.deleteWebhook({ drop_pending_updates: false })).toBe(true);
    const info = await client.getWebhookInfo();
    expect(info.pending_update_count).toBe(3);
    expect(info.last_error_date).toBe(1_764_700_000);
    expect(calls.map((c) => c.url.split("/").pop())).toEqual(["getMe", "setWebhook", "deleteWebhook", "getWebhookInfo"]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      url: "https://x.example/telegram/webhook",
      secret_token: "s",
      allowed_updates: ["message"],
      max_connections: 4,
      drop_pending_updates: true,
    });
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ drop_pending_updates: false });
  });

  it("sendDocument uploads multipart/form-data with a Blob, file name and content type (T2, T61)", async () => {
    const { fetch, calls } = recordingFetch(() => apiOk(sentMessage(9)));
    const client = createTelegramClient(TOKEN, { fetch });
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
    const msg = await client.sendDocument({
      chat_id: -1001234567890,
      document: { name: "label-1001.pdf", contentType: "application/pdf", bytes },
      caption: "Етикетка <b>#1001</b>",
      parse_mode: "HTML",
      protect_content: true,
      reply_markup: { inline_keyboard: [[{ text: "Приховати", callback_data: "h:x" }]] },
    });
    expect(msg.message_id).toBe(9);
    const { init, url } = calls[0]!;
    expect(url).toBe(`${TELEGRAM_API_BASE}/bot${TOKEN}/sendDocument`);
    expect(init.headers).toBeUndefined(); // межу multipart задає fetch
    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    expect(form.get("chat_id")).toBe("-1001234567890");
    const file = form.get("document") as File;
    expect(file).toBeInstanceOf(Blob);
    expect(file.name).toBe("label-1001.pdf");
    expect(file.type).toBe("application/pdf");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    expect(form.get("caption")).toBe("Етикетка <b>#1001</b>");
    expect(form.get("parse_mode")).toBe("HTML");
    expect(form.get("protect_content")).toBe("true");
    expect(JSON.parse(String(form.get("reply_markup")))).toEqual({ inline_keyboard: [[{ text: "Приховати", callback_data: "h:x" }]] });
    expect(form.get("disable_notification")).toBeNull();
  });

  it("surrounding whitespace of the environment variable is dropped (same as webhookSecretFor)", async () => {
    const { fetch, calls } = recordingFetch(() => apiOk({ id: 7, is_bot: true, first_name: "Bot", username: "OneTunneTestBot" }));
    await createTelegramClient(`  ${TOKEN}\n`, { fetch }).getMe();
    expect(calls[0]!.url).toBe(`${TELEGRAM_API_BASE}/bot${TOKEN}/getMe`);
  });

  it("an unusable token is never placed in a URL: invalid_token without a request", async () => {
    const { fetch, calls } = recordingFetch(() => apiOk(true));
    for (const bad of ["", "abc/../../x", "12:ab cd", "12:ab?x=1", "12:ab#x"]) {
      const err = await caught(createTelegramClient(bad, { fetch }).getMe());
      expect(err.code).toBe("invalid_token");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("Telegram client: errors", () => {
  it("ok=false → api_<error_code> with sanitized description; no retryAfter without parameters", async () => {
    const { fetch } = recordingFetch(() => apiError(400, "Bad Request: chat not found"));
    const err = await caught(createTelegramClient(TOKEN, { fetch }).sendMessage({ chat_id: 1, text: "x" }));
    expect(err.code).toBe("api_400");
    expect(err.method).toBe("sendMessage");
    expect(err.description).toBe("Bad Request: chat not found");
    expect(err.httpStatus).toBe(400);
    expect(err.retryAfter).toBeUndefined();
    expect(err.message).toBe("Telegram sendMessage: api_400");
  });

  it("429 → retryAfter from parameters.retry_after (T6)", async () => {
    const { fetch } = recordingFetch(() => apiError(429, "Too Many Requests: retry after 7", { retry_after: 7 }));
    const err = await caught(createTelegramClient(TOKEN, { fetch }).sendMessage({ chat_id: 1, text: "x" }));
    expect(err.code).toBe("api_429");
    expect(err.retryAfter).toBe(7);
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({ code: "api_429", retryAfter: 7, method: "sendMessage" });
  });

  it("non-JSON error body → http_<status>; 2xx without the expected result → invalid_response", async () => {
    const bad = await caught(createTelegramClient(TOKEN, { fetch: async () => new Response("<html>Bad gateway</html>", { status: 502 }) }).getMe());
    expect(bad.code).toBe("http_502");
    const odd = await caught(createTelegramClient(TOKEN, { fetch: async () => apiOk(true) }).sendMessage({ chat_id: 1, text: "x" }));
    expect(odd.code).toBe("invalid_response");
    const notJson = await caught(createTelegramClient(TOKEN, { fetch: async () => new Response("ok", { status: 200 }) }).getMe());
    expect(notJson.code).toBe("invalid_response");
    const noCode = await caught(createTelegramClient(TOKEN, { fetch: async () => new Response(JSON.stringify({ ok: false, description: "x" }), { status: 409 }) }).getMe());
    expect(noCode.code).toBe("http_409");
  });

  it("network failure → network (error name/code only — undici text may contain the URL with the token)", async () => {
    const fetch: FetchLike = async (url) => {
      throw Object.assign(new TypeError(`fetch failed for ${url}`), { cause: Object.assign(new Error(`connect ECONNREFUSED ${url}`), { code: "ECONNREFUSED" }) });
    };
    const err = await caught(createTelegramClient(TOKEN, { fetch }).getMe());
    expect(err.code).toBe("network");
    expect(err.description).toBe("TypeError/ECONNREFUSED");
  });

  it("timeout: JSON requests abort after timeoutMs; uploads use the longer upload timeout", async () => {
    const fetch = slowFetch(80, () => apiOk(sentMessage(3)));
    const client = createTelegramClient(TOKEN, { fetch, timeoutMs: 20, uploadTimeoutMs: 1_000 });
    const err = await caught(client.sendMessage({ chat_id: 1, text: "x" }));
    expect(err.code).toBe("timeout");
    const doc = await client.sendDocument({ chat_id: 1, document: { name: "a.pdf", contentType: "application/pdf", bytes: new Uint8Array([1]) } });
    expect(doc.message_id).toBe(3);
  });

  it("the token never appears in errors, even if Telegram echoes it in the description", async () => {
    const echo = `Unauthorized: bot${TOKEN} is invalid (${TOKEN})`;
    const { fetch } = recordingFetch(() => apiError(401, echo));
    const err = await caught(createTelegramClient(TOKEN, { fetch }).getMe());
    expect(err.code).toBe("api_401");
    expect(err.description).toBe("Unauthorized: bot*** is invalid (***)");
  });

  it("maskBotToken masks the exact token and any bot<id>:<secret> fragment", () => {
    expect(maskBotToken(`x bot${TOKEN}/getMe y`, TOKEN)).toBe("x bot***/getMe y");
    expect(maskBotToken("https://api.telegram.org/bot123:ABC-def_9/sendMessage")).toBe("https://api.telegram.org/bot***/sendMessage");
  });
});

describe("withFloodRetry (T6, docs/stage8-design.md §6)", () => {
  const flood = (seconds: number) => new TelegramApiError({ code: "api_429", method: "sendMessage", retryAfter: seconds });

  it("waits retry_after ≤ 5 s and retries once", async () => {
    const sleep = vi.fn(async () => {});
    let n = 0;
    const result = await withFloodRetry(async () => {
      n += 1;
      if (n === 1) throw flood(3);
      return "sent";
    }, { sleep });
    expect(result).toBe("sent");
    expect(n).toBe(2);
    expect(sleep).toHaveBeenCalledWith(3000);
  });

  it("rethrows when retry_after > 5 s (the queue retries later) or the retry fails again", async () => {
    const sleep = vi.fn(async () => {});
    await expect(withFloodRetry(async () => { throw flood(30); }, { sleep })).rejects.toMatchObject({ retryAfter: 30 });
    expect(sleep).not.toHaveBeenCalled();
    let n = 0;
    await expect(withFloodRetry(async () => { n += 1; throw flood(1); }, { sleep })).rejects.toMatchObject({ code: "api_429" });
    expect(n).toBe(2);
  });

  it("does not retry errors without retry_after", async () => {
    let n = 0;
    await expect(withFloodRetry(async () => { n += 1; throw new TelegramApiError({ code: "api_400", method: "x" }); })).rejects.toMatchObject({ code: "api_400" });
    expect(n).toBe(1);
  });
});
