/**
 * Етап 8 (S8-3B): демо-симулятор чату Telegram — /demo/telegram/simulator (docs/stage8-design.md §11).
 *
 * ЛИШЕ демо: маршрут монтується тільки під /demo (app/routes.ts); запит не з /demo/ → 404 ще до автентифікації, а
 * контекст не демо (getRequestContext) → теж 404 (захист двічі). Чат — того самого конвеєра ядра, що й Telegram
 * (simulateInbound → processInbound, транспорт SimulatorTransport у messenger_sim_messages; S8-1A):
 * - чат поточної демо-ролі (cookie ot_demo_role): власник — "sim-owner-1", працівник — "sim-staff-1";
 * - повідомлення бота — HTML нашого рендерера, але сторінка вважає його НЕДОВІРЕНИМ: sanitizeSimHtml на сервері
 *   перетворює його на дерево вузлів (лише b, i, code, a з https-адресою, переноси рядків), а React виводить вузли як
 *   елементи й текст — без dangerouslySetInnerHTML; будь-які інші теги / атрибути (on*, style, javascript:) відкидаються;
 * - кнопки під повідомленнями → POST «press» (callback), постійна клавіатура й поле введення → POST «send» (текст
 *   розбирається ТИМ САМИМ правилом, що вебхук Telegram — parseTelegramUpdate: «/start КОД», «/команда», текст);
 * - документи: завантаження байтів, збережених транспортом (base64 ≤ 2 МБ), дією «download» цієї сторінки з тим самим
 *   типом вмісту; більші — лише примітка (too_large);
 * - «Прив'язати цей чат» — справжній потік: createLinkCode для поточного демо-актора → «/start <код>» через
 *   simulateInbound (код у чаті не зберігається — ядро маскує «/start •••»);
 * - «Очистити чат» — resetSimChat (прив'язка лишається);
 * - автооновлення кожні 3 с (useRevalidator): loader на кожному запиті того самого origin крутить «насос» демо
 *   pumpMessenger (сповіщення, фонові дії, масові операції) — не більше SIM_PUMP_MAX_STEPS кроків за раз.
 * Дії — React Router actions сторінки (перевірка Origin вбудована). Дані вигадані; у журнал бота текст не пишеться.
 */
import { randomUUID } from "node:crypto";
import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { and, desc, eq } from "drizzle-orm";
import { useFetcher, useLoaderData, useRevalidator, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { useHref } from "~/components/shell";
import { messengerSimMessages } from "~/db/schema";
import { SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { useLocale, useT } from "~/i18n";
import { getEnv } from "~/lib/env.server";
import { formatDateTime } from "~/lib/format";
import { MAX_CALLBACK_BYTES, utf8Bytes } from "~/modules/messenger/callbacks";
import type { CoreDeps } from "~/modules/messenger/core.server";
import { createLinkCode, findLinkForAddress } from "~/modules/messenger/links.server";
import { loadBotPolicy } from "~/modules/messenger/policy.server";
import { pumpMessenger } from "~/modules/messenger/pump.server";
import { listSimMessages, resetSimChat, simulateInbound, type SimMessage } from "~/modules/messenger/simulator/chat.server";
import { SimulatorTransport } from "~/modules/messenger/simulator/transport.server";
import type { InboundEvent, InboundSender } from "~/modules/messenger/types";
import { telegramStatus } from "~/modules/telegram/setup.server";
import { parseTelegramUpdate } from "~/modules/telegram/webhook.server";
import { getRequestContext } from "~/server/context.server";
import { formString, isSameOrigin, toActionError } from "~/server/http.server";
import type { RequestContext } from "~/server/types";
import { Badge, Banner, Button, Disclosure, Page, Stack, Text } from "~/ui";

/** Чати симулятора за демо-роллю (CHECK адреси: ^sim-[a-z0-9-]{1,40}$). */
export const SIM_ADDRESSES = { owner: "sim-owner-1", staff: "sim-staff-1" } as const;
/** Скільки останніх повідомлень показує сторінка. */
export const SIM_HISTORY_LIMIT = 200;
/** Межа кроків «насоса» за один запит сторінки (pump.server: ≤ PUMP_MAX_STEPS = 50). */
export const SIM_PUMP_MAX_STEPS = 12;
/** Автооновлення чату, мс. */
export const SIM_REFRESH_MS = 3000;
/** Найдовший текст повідомлення (Telegram: 4096 символів, T67). */
export const SIM_TEXT_MAX = 4096;
/** Найдовший HTML, який розбирає sanitizeSimHtml (більше — обрізається). */
const SANITIZE_MAX_INPUT = 20_000;
/** Найбільше вузлів дерева з одного повідомлення. */
const SANITIZE_MAX_NODES = 3_000;
/** Найбільша вкладеність дозволених тегів. */
const SANITIZE_MAX_DEPTH = 8;

export function simAddressFor(actor: Pick<Actor, "role">): string {
  return actor.role === "owner" ? SIM_ADDRESSES.owner : SIM_ADDRESSES.staff;
}

function notFound(): Response {
  return new Response("Not Found", { status: 404 });
}

/** Лише /demo/…: у /app симулятора немає (до будь-якої автентифікації). */
function assertDemoPath(request: Request): void {
  if (!new URL(request.url).pathname.startsWith("/demo/")) throw notFound();
}

// ---------------------------------------------------------------- безпечний HTML повідомлень

/** Вузол безпечного дерева повідомлення: лише текст, перенос рядка, b / i / code і посилання https. */
export type SimNode =
  | { t: "text"; v: string }
  | { t: "br" }
  | { t: "b" | "i" | "code"; c: SimNode[] }
  | { t: "a"; href: string; c: SimNode[] };

const FORMAT_TAGS = new Set(["b", "i", "code"]);
/** Теги, ВМІСТ яких відкидається повністю (не лише розмітка). */
const DROP_CONTENT_TAGS = new Set(["script", "style", "iframe", "object", "embed", "template", "noscript", "textarea", "title", "svg", "math", "frame", "frameset", "noembed", "xmp"]);
const TAG_RE = /<(\/?)([A-Za-z][A-Za-z0-9-]{0,30})((?:\s[^<>]*)?)\/?>/g;
const HREF_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const ENTITY_RE = /&(?:(lt|gt|amp|quot|apos);|#(\d{1,7});|#[xX]([0-9A-Fa-f]{1,6});)/g;

/** HTML-сутності Telegram (T99): іменовані &lt; &gt; &amp; &quot; (+ &apos;) і числові; інші — як є. */
export function decodeEntities(text: string): string {
  return text.replace(ENTITY_RE, (match, named: string | undefined, dec: string | undefined, hex: string | undefined) => {
    if (named) return { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }[named.toLowerCase() as "lt"] ?? match;
    const cp = dec !== undefined ? Number(dec) : Number.parseInt(hex ?? "", 16);
    if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return match;
    return String.fromCodePoint(cp);
  });
}

/** Посилання лише https (нормалізоване через URL); javascript:, data:, tg:, http: тощо → null (текст без посилання). */
export function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!/^https:/i.test(value) || /[\u0000-\u001f\u007f\s]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname !== "" ? url.href : null;
  } catch {
    return null;
  }
}

interface Frame {
  tag: "root" | "b" | "i" | "code" | "a" | "a-plain";
  c: SimNode[];
}

/**
 * Недовірений HTML повідомлення бота → безпечне дерево вузлів (сервер; клієнт рендерить вузли елементами React).
 * Дозволено лише <b>, <i>, <code>, <a href="https://…"> і переноси рядків ("\n", <br>). Інші теги відкидаються (текст
 * усередині лишається; вміст script / style / iframe … — ні), атрибути не переносяться взагалі (крім перевіреного href),
 * посилання не https — звичайний текст. Сутності розкодовуються; React екранує текст під час виведення.
 */
export function sanitizeSimHtml(html: unknown): SimNode[] {
  const input = typeof html === "string" ? html.slice(0, SANITIZE_MAX_INPUT) : "";
  const root: Frame = { tag: "root", c: [] };
  const stack: Frame[] = [root];
  let nodes = 0;
  const top = () => stack[stack.length - 1]!;
  const push = (node: SimNode): void => {
    if (nodes >= SANITIZE_MAX_NODES) return;
    nodes++;
    const target = top().c;
    const last = target[target.length - 1];
    if (node.t === "text" && last?.t === "text") {
      last.v += node.v;
      return;
    }
    target.push(node);
  };
  const pushText = (raw: string): void => {
    if (!raw) return;
    const parts = decodeEntities(raw).split(/\r\n|\r|\n/);
    parts.forEach((part, i) => {
      if (i > 0) push({ t: "br" });
      if (part) push({ t: "text", v: part });
    });
  };

  let pos = 0;
  TAG_RE.lastIndex = 0;
  for (let m = TAG_RE.exec(input); m !== null; m = TAG_RE.exec(input)) {
    pushText(input.slice(pos, m.index));
    pos = TAG_RE.lastIndex;
    const closing = m[1] === "/";
    const name = m[2]!.toLowerCase();
    if (closing) {
      // Закриває найближчий відкритий дозволений тег із цією назвою (зайвий / чужий закривальний тег — ігнор).
      const wanted = name === "a" ? ["a", "a-plain"] : [name];
      for (let i = stack.length - 1; i > 0; i--) {
        if (wanted.includes(stack[i]!.tag)) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (DROP_CONTENT_TAGS.has(name)) {
      // Пропускаємо все до відповідного закривального тегу (без нього — до кінця).
      const close = new RegExp(`</${name}\\s*>`, "i");
      close.lastIndex = 0;
      const rest = input.slice(pos);
      const found = close.exec(rest);
      pos = found ? pos + found.index + found[0].length : input.length;
      TAG_RE.lastIndex = pos;
      continue;
    }
    if (name === "br") {
      push({ t: "br" });
      continue;
    }
    if (stack.length > SANITIZE_MAX_DEPTH) continue;
    if (FORMAT_TAGS.has(name)) {
      const node = { t: name as "b" | "i" | "code", c: [] as SimNode[] };
      push(node);
      if (top().c[top().c.length - 1] === node) stack.push({ tag: node.t, c: node.c });
      continue;
    }
    if (name === "a") {
      const insideLink = stack.some((f) => f.tag === "a" || f.tag === "a-plain");
      const attr = HREF_RE.exec(m[3] ?? "");
      const href = insideLink ? null : safeHttpsUrl(attr ? decodeEntities(attr[1] ?? attr[2] ?? attr[3] ?? "") : null);
      if (href) {
        const node = { t: "a" as const, href, c: [] as SimNode[] };
        push(node);
        if (top().c[top().c.length - 1] === node) stack.push({ tag: "a", c: node.c });
      } else {
        // Недозволене посилання: текст усередині — у поточний вузол (без посилання).
        stack.push({ tag: "a-plain", c: top().c });
      }
      continue;
    }
    // Будь-який інший тег (span, img, div, u, s, …) — розмітка відкидається, текст лишається.
  }
  pushText(input.slice(pos));
  return root.c;
}

/** Текст дерева (тести, підписи): <br> → "\n". */
export function simNodesText(nodes: readonly SimNode[]): string {
  return nodes.map((n) => (n.t === "text" ? n.v : n.t === "br" ? "\n" : simNodesText(n.c))).join("");
}

// ---------------------------------------------------------------- подання повідомлень

export interface SimButtonView {
  text: string;
  /** Дані кнопки (≤ 64 байти) — для POST «press»; null — кнопка недійсна (вимкнена). */
  callback: string | null;
  /** Лише https; інакше null. */
  url: string | null;
}

interface SimBase {
  id: number;
  messageId: number;
  at: Date;
}

export type SimMessageView =
  | (SimBase & { dir: "in"; kind: "text"; text: string })
  | (SimBase & { dir: "in"; kind: "callback"; label: string | null })
  | (SimBase & { dir: "in"; kind: "voice"; seconds: number })
  | (SimBase & { dir: "in"; kind: "unsupported" })
  | (SimBase & { dir: "out"; kind: "message"; nodes: SimNode[]; buttons: SimButtonView[][]; protect: boolean; edited: boolean; deleted: boolean })
  | (SimBase & {
      dir: "out";
      kind: "document";
      name: string;
      contentType: string;
      size: number;
      caption: SimNode[];
      protect: boolean;
      downloadable: boolean;
      deleted: boolean;
    })
  | (SimBase & {
      dir: "out";
      kind: "photo";
      /** Адреса фото лише https:// (safeHttpsUrl); null — немає / видалено (показується лише підпис). */
      url: string | null;
      caption: SimNode[];
      buttons: SimButtonView[][];
      protect: boolean;
      deleted: boolean;
      /** Фото альбому (Telegram sendMediaGroup): кілька фото поспіль без кнопок — щільніше. */
      album: boolean;
    })
  | (SimBase & { dir: "out"; kind: "answer"; text: string; alert: boolean });

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isCallbackData(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && utf8Bytes(v) <= MAX_CALLBACK_BYTES && /^[\x21-\x7e]+$/.test(v);
}

function buttonsOf(raw: unknown): SimButtonView[][] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(Array.isArray)
    .slice(0, 20)
    .map((row: unknown[]) =>
      row
        .filter(isRecord)
        .slice(0, 8)
        .map((b) => ({
          text: str(b.text).slice(0, 120) || "•",
          callback: isCallbackData(b.callback) ? b.callback : null,
          url: typeof b.url === "string" ? safeHttpsUrl(b.url) : null,
        })),
    )
    .filter((row) => row.length > 0);
}

/** Постійна клавіатура: останній рядок «out», що її задав (rows) або прибрав ("remove"), — як у Telegram (T54). */
export interface SimKeyboardView {
  rows: string[][];
  placeholder: string | null;
}

function keyboardOf(raw: unknown): SimKeyboardView | "remove" | null {
  if (raw === "remove") return "remove";
  if (!isRecord(raw) || !Array.isArray(raw.rows)) return null;
  const rows = raw.rows
    .filter(Array.isArray)
    .slice(0, 12)
    .map((row: unknown[]) => row.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.slice(0, 64)).slice(0, 6))
    .filter((row) => row.length > 0);
  return { rows, placeholder: typeof raw.placeholder === "string" ? raw.placeholder.slice(0, 64) : null };
}

export interface SimChatView {
  messages: SimMessageView[];
  keyboard: SimKeyboardView | null;
  /** Підказка поля введення ForceReply останнього повідомлення бота. */
  forceReply: string | null;
}

/** Рядки messenger_sim_messages → подання для сторінки (без base64 документів, HTML — лише як безпечне дерево). */
export function buildChatView(rows: readonly SimMessage[]): SimChatView {
  const messages: SimMessageView[] = [];
  let keyboard: SimKeyboardView | null = null;
  let forceReply: string | null = null;
  const outById = new Map<number, SimButtonView[][]>();
  for (const row of rows) {
    const p = isRecord(row.payload) ? row.payload : {};
    const base: SimBase = { id: row.id, messageId: row.messageId, at: row.createdAt };
    if (row.direction === "in") {
      switch (p.kind) {
        case "start":
        case "command":
        case "text":
          messages.push({ ...base, dir: "in", kind: "text", text: str(p.text).slice(0, SIM_TEXT_MAX) });
          break;
        case "callback": {
          const data = str(p.data);
          const target = typeof p.messageId === "number" ? outById.get(p.messageId) : undefined;
          const label = target?.flat().find((b) => b.callback === data)?.text ?? null;
          messages.push({ ...base, dir: "in", kind: "callback", label });
          break;
        }
        case "voice":
          messages.push({ ...base, dir: "in", kind: "voice", seconds: typeof p.durationSec === "number" ? p.durationSec : 0 });
          break;
        default:
          messages.push({ ...base, dir: "in", kind: "unsupported" });
      }
      continue;
    }
    const deleted = row.deletedAt !== null;
    if (p.kind === "message") {
      const buttons = buttonsOf(p.buttons);
      outById.set(row.messageId, buttons);
      messages.push({ ...base, dir: "out", kind: "message", nodes: deleted ? [] : sanitizeSimHtml(p.html), buttons: deleted ? [] : buttons, protect: p.protect === true, edited: row.editedAt !== null, deleted });
      const kb = keyboardOf(p.replyKeyboard);
      if (kb === "remove") keyboard = null;
      else if (kb) keyboard = kb;
      forceReply = !deleted && isRecord(p.forceReply) && typeof p.forceReply.placeholder === "string" ? p.forceReply.placeholder.slice(0, 64) : null;
    } else if (p.kind === "document") {
      const stored = p.status === "stored" && typeof p.data === "string" && p.data.length > 0;
      messages.push({
        ...base,
        dir: "out",
        kind: "document",
        name: safeFileName(str(p.name)),
        contentType: safeContentType(str(p.contentType)),
        size: typeof p.size === "number" && Number.isFinite(p.size) ? p.size : 0,
        caption: deleted ? [] : sanitizeSimHtml(p.caption),
        protect: p.protect === true,
        downloadable: stored && !deleted,
        deleted,
      });
    } else if (p.kind === "photo") {
      const buttons = buttonsOf(p.buttons);
      outById.set(row.messageId, buttons);
      messages.push({
        ...base,
        dir: "out",
        kind: "photo",
        url: deleted ? null : safeHttpsUrl(typeof p.url === "string" ? p.url : null),
        caption: deleted ? [] : sanitizeSimHtml(p.caption),
        buttons: deleted ? [] : buttons,
        protect: p.protect === true,
        deleted,
        album: p.album === true,
      });
    } else if (p.kind === "answer") {
      messages.push({ ...base, dir: "out", kind: "answer", text: str(p.text).slice(0, 200), alert: p.alert === true });
    }
  }
  return { messages, keyboard, forceReply };
}

/** Типи файлів, які сторінка віддає з тим самим типом вмісту; інші — як двійкові. */
const SAFE_CONTENT_TYPES = new Set(["application/pdf", "text/csv", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/zip"]);

export function safeContentType(value: string): string {
  const base = value.split(";")[0]!.trim().toLowerCase();
  return SAFE_CONTENT_TYPES.has(base) ? base : "application/octet-stream";
}

export function safeFileName(value: string): string {
  const clean = value.replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^[.\s]+/, "").trim();
  return Array.from(clean).slice(0, 100).join("") || "document";
}

// ---------------------------------------------------------------- сервер

function simDeps(ctx: RequestContext): CoreDeps {
  return {
    // Актор контексту — системний: ядро замінює його прив'язаним користувачем із поточними правами.
    ctx: { mode: ctx.mode, db: ctx.db, actor: SYSTEM_ACTOR, carriers: ctx.carriers, shopify: ctx.shopify, now: ctx.now },
    transport: new SimulatorTransport(ctx.db, { now: ctx.now }),
    ownerIds: getEnv().ownerShopifyUserIds,
  };
}

/** Відправник симулятора: вигаданий id і мітка за роллю; мова — мова інтерфейсу (бот бере її під час прив'язки). */
function simSender(ctx: RequestContext): InboundSender {
  const owner = ctx.actor.role === "owner";
  return { externalId: owner ? "700000101" : "700000102", label: owner ? "@demo_owner_sim" : "@demo_staff_sim", languageCode: ctx.locale };
}

/**
 * Текст поля введення → подія ТИМ САМИМ розбором, що й вебхук Telegram («/start КОД», «/команда@бот арг», текст).
 * Не експортується: webhook.server — серверний модуль, а експорти сторінки (крім loader / action) потрапляють у клієнт.
 */
function eventFromText(text: string, now: Date): InboundEvent {
  const envelope = parseTelegramUpdate(
    {
      update_id: 1,
      message: { message_id: 1, date: Math.floor(now.getTime() / 1000), chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false, first_name: "Simulator" }, text },
    },
    now,
  );
  return envelope?.event ?? { kind: "text", text };
}

async function demoContext(request: Request): Promise<RequestContext> {
  assertDemoPath(request);
  const ctx = await getRequestContext(request);
  if (ctx.mode !== "demo") throw notFound();
  return ctx;
}

/** Останні SIM_HISTORY_LIMIT повідомлень чату (за порядком). */
async function recentMessages(ctx: RequestContext, address: string): Promise<{ rows: SimMessage[]; truncated: boolean }> {
  const [cut] = await ctx.db
    .select({ id: messengerSimMessages.id })
    .from(messengerSimMessages)
    .where(eq(messengerSimMessages.address, address))
    .orderBy(desc(messengerSimMessages.id))
    .offset(SIM_HISTORY_LIMIT)
    .limit(1);
  const rows = await listSimMessages(ctx.db, address, cut ? { afterId: cut.id, limit: SIM_HISTORY_LIMIT } : { limit: SIM_HISTORY_LIMIT });
  return { rows, truncated: Boolean(cut) };
}

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await demoContext(request);
  const address = simAddressFor(ctx.actor);
  // «Насос» демо: сповіщення, фонові дії й масові операції бота просуваються на запитах симулятора (лише той самий origin).
  if (isSameOrigin(request)) await pumpMessenger(simDeps(ctx), { maxSteps: SIM_PUMP_MAX_STEPS });
  const policy = await loadBotPolicy(ctx.db);
  const link = await findLinkForAddress(ctx.db, "telegram", address);
  const status = await telegramStatus(ctx);
  const recent = await recentMessages(ctx, address);
  const chat = buildChatView(recent.rows);
  return {
    role: ctx.actor.role,
    address,
    link: link === null ? "none" : link.status !== "active" ? "disabled" : link.actorId === ctx.actor.id ? "self" : "other",
    policy: { enabled: policy.enabled, allowStaff: policy.allowStaff },
    botUsername: status.botUsername,
    ...chat,
    truncated: recent.truncated,
    refreshMs: SIM_REFRESH_MS,
    telegramHref: "/demo/telegram",
  };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

export const SIM_INTENTS = ["send", "press", "voice", "link", "clear", "download"] as const;
export type SimIntent = (typeof SIM_INTENTS)[number];

export type SimActionResult =
  | { ok: true; intent: SimIntent; file?: { name: string; contentType: string; data: string } }
  | { ok: false; intent: SimIntent | ""; error: string; params?: Record<string, string | number> };

function isSimIntent(v: string): v is SimIntent {
  return (SIM_INTENTS as readonly string[]).includes(v);
}

export async function action({ request }: ActionFunctionArgs): Promise<SimActionResult> {
  const ctx = await demoContext(request);
  const form = await request.formData();
  const intent = formString(form, "intent");
  if (!isSimIntent(intent)) return { ok: false, intent: "", error: "error.generic" };
  const address = simAddressFor(ctx.actor);
  const deps = simDeps(ctx);
  const sender = simSender(ctx);
  try {
    switch (intent) {
      case "send": {
        const text = formString(form, "text");
        if (!text.trim()) return { ok: false, intent, error: "telegramPage.sim.error.empty" };
        if (Array.from(text).length > SIM_TEXT_MAX) return { ok: false, intent, error: "telegramPage.sim.error.tooLong", params: { max: SIM_TEXT_MAX } };
        await simulateInbound(deps, address, sender, eventFromText(text, ctx.now()));
        return { ok: true, intent };
      }
      case "press": {
        const data = formString(form, "data");
        const messageId = Number(formString(form, "messageId"));
        if (!isCallbackData(data) || !Number.isSafeInteger(messageId) || messageId < 1) return { ok: false, intent, error: "telegramPage.sim.error.badButton" };
        await simulateInbound(deps, address, sender, { kind: "callback", data, callbackId: `sim-${randomUUID()}`, messageId });
        return { ok: true, intent };
      }
      case "voice":
        await simulateInbound(deps, address, sender, { kind: "voice", durationSec: 3 });
        return { ok: true, intent };
      case "link": {
        // Справжній потік: код для поточного демо-користувача → «/start <код>» у цьому чаті. Вимкнений бот / заборона
        // працівникам — зрозуміла відмова одразу (ядро інакше мовчки проігнорувало б код).
        const policy = await loadBotPolicy(ctx.db);
        if (!policy.enabled) return { ok: false, intent, error: "telegramPage.sim.error.botDisabled" };
        if (ctx.actor.role !== "owner" && !policy.allowStaff) return { ok: false, intent, error: "telegramPage.my.blocked.staff_not_allowed" };
        const { code } = await createLinkCode(ctx);
        await simulateInbound(deps, address, sender, { kind: "start", payload: code });
        return { ok: true, intent };
      }
      case "clear":
        await resetSimChat(ctx.db, address);
        return { ok: true, intent };
      case "download": {
        const id = Number(formString(form, "id"));
        if (!Number.isSafeInteger(id) || id < 1) return { ok: false, intent, error: "telegramPage.sim.error.noFile" };
        const [row] = await ctx.db
          .select()
          .from(messengerSimMessages)
          .where(and(eq(messengerSimMessages.id, id), eq(messengerSimMessages.address, address)));
        const p = row && isRecord(row.payload) ? row.payload : null;
        if (!row || row.deletedAt !== null || !p || p.kind !== "document" || p.status !== "stored" || typeof p.data !== "string") {
          return { ok: false, intent, error: "telegramPage.sim.error.noFile" };
        }
        return { ok: true, intent, file: { name: safeFileName(str(p.name)), contentType: safeContentType(str(p.contentType)), data: p.data } };
      }
    }
  } catch (e) {
    return { ...toActionError(e), intent };
  }
}

// ---------------------------------------------------------------- сторінка

export default function TelegramSimulatorPage() {
  const data = useLoaderData<typeof loader>();
  const t = useT();
  const href = useHref();
  const fetcher = useFetcher<typeof action>({ key: "telegram-sim" });
  const download = useFetcher<typeof action>({ key: "telegram-sim-download" });
  const revalidator = useRevalidator();
  const listRef = useRef<HTMLDivElement>(null);
  const busy = fetcher.state !== "idle";
  const last = data.messages[data.messages.length - 1];
  const lastKey = last ? `${data.messages.length}:${last.id}` : "0";

  // Автооновлення (і «насос» демо в loader-і), поки сторінка видима й нічого не надсилається.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || revalidator.state !== "idle" || busy) return;
      void revalidator.revalidate();
    }, data.refreshMs);
    return () => window.clearInterval(timer);
  }, [revalidator, busy, data.refreshMs]);

  // Нове повідомлення → прокрутка вниз (як у месенджері).
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastKey]);

  // Завантаження документа: байти з дії → файл із тим самим типом вмісту.
  useEffect(() => {
    const d = download.data;
    if (!d || !d.ok || d.intent !== "download" || !d.file) return;
    const binary = window.atob(d.file.data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: d.file.contentType }));
    const a = document.createElement("a");
    a.href = url;
    a.download = d.file.name;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }, [download.data]);

  const error = [fetcher.data, download.data].find((d): d is Extract<SimActionResult, { ok: false }> => Boolean(d && !d.ok));
  const placeholder = data.forceReply ?? data.keyboard?.placeholder ?? t("telegramPage.sim.inputPlaceholder");

  return (
    <Page
      title={t("telegramPage.sim.title")}
      subtitle={t("telegramPage.sim.subtitle")}
      backHref={href("telegram")}
      backLabel={t("telegramPage.sim.back")}
      titleMeta={<Badge tone="outline">{t(`role.${data.role}`)}</Badge>}
    >
      <style data-ot-tg-sim="" dangerouslySetInnerHTML={{ __html: SIM_CSS }} />
      <Stack gap={4}>
        <Banner tone="info">{t("telegramPage.sim.demoNote", { role: t(`role.${data.role}`) })}</Banner>
        {!data.policy.enabled ? <Banner tone="warning">{t("telegramPage.sim.botDisabled")}</Banner> : null}
        {data.role !== "owner" && !data.policy.allowStaff ? <Banner tone="warning">{t("telegramPage.sim.staffNotAllowed")}</Banner> : null}
        {error ? (
          <Banner tone="critical" title={t("error.title")}>
            {t(error.error, error.params)}
          </Banner>
        ) : null}
        <div className="ot-sim-toolbar">
          <LinkState state={data.link} />
          <div className="ot-sim-toolbar__actions">
            {data.link !== "self" ? (
              <fetcher.Form method="post">
                <input type="hidden" name="intent" value="link" />
                <Button type="submit" variant="primary" size="sm" loading={busy && fetcher.formData?.get("intent") === "link"}>
                  {t("telegramPage.sim.link")}
                </Button>
              </fetcher.Form>
            ) : null}
            <fetcher.Form method="post">
              <input type="hidden" name="intent" value="clear" />
              <Button type="submit" size="sm" disabled={busy}>
                {t("telegramPage.sim.clear")}
              </Button>
            </fetcher.Form>
          </div>
        </div>
        <section className="ot-sim-phone" aria-label={t("telegramPage.sim.chatLabel")}>
          <header className="ot-sim-phone__header">
            <span className="ot-sim-avatar" aria-hidden="true">
              OT
            </span>
            <span className="ot-sim-phone__title">
              <strong>ONE TUNNE Logistics</strong>
              <span>{data.botUsername ? `@${data.botUsername}` : t("telegramPage.sim.botDemo")}</span>
            </span>
          </header>
          <div className="ot-sim-messages" ref={listRef} role="log" aria-live="polite" aria-label={t("telegramPage.sim.messagesLabel")}>
            {data.truncated ? <p className="ot-sim-system">{t("telegramPage.sim.truncated", { count: data.messages.length })}</p> : null}
            {data.messages.length === 0 ? <p className="ot-sim-system">{t("telegramPage.sim.empty")}</p> : null}
            {data.messages.map((m) => (
              <SimMessageRow key={m.id} message={m} fetcher={fetcher} download={download} busy={busy} />
            ))}
          </div>
          {data.keyboard && data.keyboard.rows.length > 0 ? (
            <fetcher.Form method="post" className="ot-sim-keyboard" aria-label={t("telegramPage.sim.keyboardLabel")}>
              <input type="hidden" name="intent" value="send" />
              {data.keyboard.rows.map((row, i) => (
                <div className="ot-sim-kb-row" key={i}>
                  {row.map((label) => (
                    <button key={label} type="submit" name="text" value={label} className="ot-sim-key" disabled={busy}>
                      {label}
                    </button>
                  ))}
                </div>
              ))}
            </fetcher.Form>
          ) : null}
          <fetcher.Form
            method="post"
            className="ot-sim-input"
            data-ot-allow-repeat=""
            onSubmit={(e) => {
              // Поле очищується одразу ПІСЛЯ того, як надсилання прочитало текст (а не по завершенні запиту: інакше
              // очищення стерло б наступне повідомлення, набране, поки бот відповідав).
              const form = e.currentTarget;
              window.setTimeout(() => form.reset(), 0);
            }}
          >
            <input type="hidden" name="intent" value="send" />
            <label className="ot-visually-hidden" htmlFor="ot-sim-text">
              {t("telegramPage.sim.inputLabel")}
            </label>
            <input id="ot-sim-text" name="text" className="ot-input ot-sim-input__field" maxLength={SIM_TEXT_MAX} placeholder={placeholder} autoComplete="off" required />
            <button type="submit" className="ot-sim-send" disabled={busy} aria-label={t("telegramPage.sim.send")}>
              {t("telegramPage.sim.send")}
            </button>
          </fetcher.Form>
          <fetcher.Form method="post" className="ot-sim-voice">
            <input type="hidden" name="intent" value="voice" />
            <button type="submit" className="ot-sim-voice__button" disabled={busy}>
              {t("telegramPage.sim.voice")}
            </button>
          </fetcher.Form>
        </section>
        <Disclosure summary={t("telegramPage.sim.howTitle")}>
          <Stack gap={1}>
            <Text variant="body-sm">{t("telegramPage.sim.how1")}</Text>
            <Text variant="body-sm">{t("telegramPage.sim.how2")}</Text>
            <Text variant="body-sm">{t("telegramPage.sim.how3")}</Text>
            <Text variant="body-sm">{t("telegramPage.sim.how4")}</Text>
            <Text variant="body-sm">{t("telegramPage.sim.how5")}</Text>
          </Stack>
        </Disclosure>
      </Stack>
    </Page>
  );
}

function LinkState({ state }: { state: LoaderData["link"] }) {
  const t = useT();
  const tone = state === "self" ? "success" : state === "none" ? "outline" : "warning";
  return (
    <span className="ot-sim-toolbar__state">
      <Badge tone={tone}>{t(`telegramPage.sim.linkState.${state}`)}</Badge>
    </span>
  );
}

type SimFetcher = ReturnType<typeof useFetcher<typeof action>>;

function SimMessageRow({ message: m, fetcher, download, busy }: { message: SimMessageView; fetcher: SimFetcher; download: SimFetcher; busy: boolean }) {
  const t = useT();
  const locale = useLocale();
  const time = <span className="ot-sim-time">{formatDateTime(m.at, locale).slice(-5)}</span>;
  if (m.dir === "in") {
    if (m.kind === "callback") return <p className="ot-sim-system">{m.label ? t("telegramPage.sim.pressed", { label: m.label }) : t("telegramPage.sim.pressedUnknown")}</p>;
    const text = m.kind === "text" ? m.text : m.kind === "voice" ? t("telegramPage.sim.voiceSent", { seconds: m.seconds }) : t("telegramPage.sim.unsupportedSent");
    return (
      <div className="ot-sim-bubble ot-sim-bubble--in">
        <span className="ot-sim-text">{text}</span>
        {time}
      </div>
    );
  }
  if (m.kind === "answer") return <p className={m.alert ? "ot-sim-system ot-sim-system--alert" : "ot-sim-system"}>{t(m.alert ? "telegramPage.sim.alert" : "telegramPage.sim.toast", { text: m.text })}</p>;
  if (m.deleted) return <p className="ot-sim-system">{t("telegramPage.sim.deleted")}</p>;
  if (m.kind === "document") {
    return (
      <div className="ot-sim-bubble ot-sim-bubble--out ot-sim-doc">
        <span className="ot-sim-doc__name">📄 {m.name}</span>
        <span className="ot-sim-doc__meta">{t(sizeParams(m.size, locale).key, { size: sizeParams(m.size, locale).size })}</span>
        {m.caption.length > 0 ? (
          <span className="ot-sim-text">
            <SimNodes nodes={m.caption} />
          </span>
        ) : null}
        {m.protect ? <span className="ot-sim-protect">{t("telegramPage.sim.protected")}</span> : null}
        {m.downloadable ? (
          <download.Form method="post">
            <input type="hidden" name="intent" value="download" />
            <input type="hidden" name="id" value={String(m.id)} />
            <button type="submit" className="ot-sim-key" disabled={download.state !== "idle"}>
              {t("telegramPage.sim.download")}
            </button>
          </download.Form>
        ) : (
          <span className="ot-sim-doc__meta">{t("telegramPage.sim.tooLarge")}</span>
        )}
        {time}
      </div>
    );
  }
  if (m.kind === "photo") {
    // Фото товару (комплектація): зображення лише за адресою https://; у демо фото зазвичай немає — лише підпис.
    return (
      <div className={m.album ? "ot-sim-out ot-sim-out--album" : "ot-sim-out"}>
        <div className="ot-sim-bubble ot-sim-bubble--out ot-sim-photo">
          {m.url ? <img className="ot-sim-photo__img" src={m.url} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <span className="ot-sim-photo__none" aria-hidden="true">📷</span>}
          {m.caption.length > 0 ? (
            <span className="ot-sim-text">
              <SimNodes nodes={m.caption} />
            </span>
          ) : null}
          {m.protect ? <span className="ot-sim-protect">{t("telegramPage.sim.protected")}</span> : null}
          {time}
        </div>
        <SimInlineButtons messageId={m.messageId} buttons={m.buttons} fetcher={fetcher} busy={busy} />
      </div>
    );
  }
  return (
    <div className="ot-sim-out">
      <div className="ot-sim-bubble ot-sim-bubble--out">
        <span className="ot-sim-text">
          <SimNodes nodes={m.nodes} />
        </span>
        {m.protect ? <span className="ot-sim-protect">{t("telegramPage.sim.protected")}</span> : null}
        <span className="ot-sim-time">
          {m.edited ? `${t("telegramPage.sim.edited")} · ` : ""}
          {formatDateTime(m.at, locale).slice(-5)}
        </span>
      </div>
      <SimInlineButtons messageId={m.messageId} buttons={m.buttons} fetcher={fetcher} busy={busy} />
    </div>
  );
}

/** Inline-кнопки під повідомленням / фото бота (натискання — та сама дія press, що й у Telegram). */
function SimInlineButtons({ messageId, buttons, fetcher, busy }: { messageId: number; buttons: SimButtonView[][]; fetcher: SimFetcher; busy: boolean }) {
  if (buttons.length === 0) return null;
  return (
    <fetcher.Form method="post" className="ot-sim-inline">
      <input type="hidden" name="intent" value="press" />
      <input type="hidden" name="messageId" value={String(messageId)} />
      {buttons.map((row, i) => (
        <div className="ot-sim-kb-row" key={i}>
          {row.map((b, j) =>
            b.url ? (
              <a key={j} className="ot-sim-key" href={b.url} target="_blank" rel="noopener noreferrer nofollow">
                {b.text} ↗
              </a>
            ) : (
              <button key={j} type="submit" name="data" value={b.callback ?? ""} className="ot-sim-key" disabled={busy || b.callback === null}>
                {b.text}
              </button>
            ),
          )}
        </div>
      ))}
    </fetcher.Form>
  );
}

/** Розмір файлу (детерміновано для SSR і браузера): КБ — ціле, МБ — один знак після коми. */
function sizeParams(bytes: number, locale: string): { key: string; size: string } {
  if (bytes >= 1024 * 1024) {
    const mb = (bytes / (1024 * 1024)).toFixed(1);
    return { key: "telegramPage.sim.sizeMb", size: locale === "uk" ? mb.replace(".", ",") : mb };
  }
  return { key: "telegramPage.sim.sizeKb", size: String(Math.max(1, Math.round(bytes / 1024))) };
}

/** Безпечне дерево → елементи React (текст екранує React; посилання лише https із sanitizeSimHtml). */
function SimNodes({ nodes }: { nodes: readonly SimNode[] }) {
  return <>{nodes.map((n, i) => renderNode(n, i))}</>;
}

function renderNode(n: SimNode, i: number): ReactNode {
  switch (n.t) {
    case "text":
      return <Fragment key={i}>{n.v}</Fragment>;
    case "br":
      return <br key={i} />;
    case "b":
      return (
        <b key={i}>
          <SimNodes nodes={n.c} />
        </b>
      );
    case "i":
      return (
        <i key={i}>
          <SimNodes nodes={n.c} />
        </i>
      );
    case "code":
      return (
        <code key={i}>
          <SimNodes nodes={n.c} />
        </code>
      );
    case "a":
      return (
        <a key={i} href={n.href} target="_blank" rel="noopener noreferrer nofollow">
          <SimNodes nodes={n.c} />
        </a>
      );
    default:
      return null;
  }
}

/** Стилі симулятора (статичний рядок; кольори — токени UI-кіту, світла й темна теми). Ширина — від 320 px. */
const SIM_CSS = `
.ot-sim-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between}
.ot-sim-toolbar__actions{display:flex;flex-wrap:wrap;gap:8px}
.ot-sim-phone{width:100%;max-width:440px;margin:0 auto;display:flex;flex-direction:column;border:1px solid var(--ot-color-border-strong);border-radius:20px;overflow:hidden;background:var(--ot-color-surface-subdued);height:min(720px,calc(100vh - 180px));min-height:440px;box-shadow:var(--ot-shadow-card)}
.ot-sim-phone__header{flex:0 0 auto;display:flex;gap:10px;align-items:center;padding:10px 12px;background:var(--ot-color-surface);border-bottom:1px solid var(--ot-color-border)}
.ot-sim-avatar{flex:0 0 auto;width:36px;height:36px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:var(--ot-color-primary);color:var(--ot-color-on-primary);font-weight:700;font-size:13px}
.ot-sim-phone__title{display:flex;flex-direction:column;min-width:0;line-height:1.25}
.ot-sim-phone__title span{font-size:12px;color:var(--ot-color-text-subdued);overflow-wrap:anywhere}
.ot-sim-messages{flex:1 1 auto;overflow-y:auto;overflow-x:hidden;padding:12px 10px;display:flex;flex-direction:column;gap:8px;min-height:0}
.ot-sim-out{display:flex;flex-direction:column;gap:4px;align-self:flex-start;max-width:92%;min-width:0}
.ot-sim-bubble{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:14px;max-width:92%;min-width:0;overflow-wrap:anywhere;word-break:break-word;font-size:14px;line-height:1.4}
.ot-sim-out>.ot-sim-bubble{max-width:100%}
.ot-sim-bubble--out{align-self:flex-start;background:var(--ot-color-surface);color:var(--ot-color-text);border:1px solid var(--ot-color-border);border-bottom-left-radius:4px}
.ot-sim-bubble--in{align-self:flex-end;background:var(--ot-color-primary);color:var(--ot-color-on-primary);border-bottom-right-radius:4px}
.ot-sim-text{white-space:normal}
.ot-sim-bubble code{font-family:var(--ot-font-mono);font-size:12px;background:var(--ot-color-surface-active);color:var(--ot-color-text);padding:0 3px;border-radius:4px}
.ot-sim-bubble a{color:inherit;text-decoration:underline}
.ot-sim-time{align-self:flex-end;font-size:11px;opacity:.7}
.ot-sim-protect{font-size:11px;color:var(--ot-color-text-subdued)}
.ot-sim-bubble--in .ot-sim-protect{color:inherit}
.ot-sim-system{align-self:center;max-width:92%;margin:0;padding:3px 10px;border-radius:999px;background:var(--ot-color-surface-active);color:var(--ot-color-text-subdued);font-size:12px;text-align:center;overflow-wrap:anywhere}
.ot-sim-system--alert{background:var(--ot-color-warning-bg);color:var(--ot-color-warning);border:1px solid var(--ot-color-warning-border)}
.ot-sim-inline,.ot-sim-keyboard{display:flex;flex-direction:column;gap:4px;margin:0}
.ot-sim-keyboard{flex:0 0 auto;padding:6px;border-top:1px solid var(--ot-color-border);background:var(--ot-color-surface);max-height:40%;overflow-y:auto}
.ot-sim-kb-row{display:flex;gap:4px;min-width:0}
.ot-sim-kb-row>*{flex:1 1 0;min-width:0}
.ot-sim-key{display:inline-flex;align-items:center;justify-content:center;min-height:36px;padding:6px 8px;border-radius:8px;border:1px solid var(--ot-color-border-strong);background:var(--ot-color-surface);color:var(--ot-color-text);font:inherit;font-size:13px;line-height:1.25;text-align:center;overflow-wrap:anywhere;cursor:pointer;text-decoration:none}
.ot-sim-key:hover:not(:disabled){background:var(--ot-color-surface-hover)}
.ot-sim-key:disabled{opacity:.55;cursor:default}
.ot-sim-key:focus-visible,.ot-sim-send:focus-visible,.ot-sim-voice__button:focus-visible{outline:2px solid var(--ot-color-focus);outline-offset:2px}
.ot-sim-doc{gap:6px}
.ot-sim-photo{gap:6px}
.ot-sim-out--album .ot-sim-photo{padding:4px}
.ot-sim-photo__img{display:block;width:100%;max-width:280px;height:auto;border-radius:10px;background:var(--ot-color-surface-subdued)}
.ot-sim-photo__none{font-size:28px;line-height:1}
.ot-sim-doc__name{font-weight:600;overflow-wrap:anywhere}
.ot-sim-doc__meta{font-size:12px;color:var(--ot-color-text-subdued)}
.ot-sim-input{flex:0 0 auto;display:flex;gap:6px;padding:8px;border-top:1px solid var(--ot-color-border);background:var(--ot-color-surface);margin:0}
.ot-sim-input__field{flex:1 1 auto;min-width:0;min-height:36px}
.ot-sim-send{flex:0 0 auto;min-height:36px;padding:6px 12px;border-radius:8px;border:0;background:var(--ot-color-primary);color:var(--ot-color-on-primary);font:inherit;font-weight:600;cursor:pointer}
.ot-sim-send:disabled{opacity:.6;cursor:default}
.ot-sim-voice{flex:0 0 auto;padding:0 8px 8px;background:var(--ot-color-surface);margin:0}
.ot-sim-voice__button{width:100%;min-height:32px;border-radius:8px;border:1px dashed var(--ot-color-border-strong);background:transparent;color:var(--ot-color-text-subdued);font:inherit;font-size:12px;cursor:pointer}
@media (max-width:420px){.ot-sim-phone{border-radius:14px;height:min(680px,calc(100vh - 140px))}.ot-sim-bubble{max-width:96%}}
`;

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
