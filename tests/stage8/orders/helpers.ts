/**
 * Етап 8 (S8-2A): помічники тестів розділів «Замовлення» й «Накладні» бота. Усе — через СПРАВЖНЄ ядро: демо-база
 * (createTestEnv, вигадані замовлення #1001…), прив'язка вигаданого чату кодом, події симулятора (simulateInbound →
 * processInbound) і повідомлення чату з messenger_sim_messages (listSimMessages). Час — керований годинник: кожна подія
 * просуває його на 3 с (обмеження частоти ядра — 30 вхідних за хвилину — тести не зачіпають).
 */
import { inflateSync } from "node:zlib";
import { expect } from "vitest";
import { SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import type { CarrierRegistry } from "~/integrations/carriers/types";
import type { CoreDeps } from "~/modules/messenger/core.server";
import { createLinkCode } from "~/modules/messenger/links.server";
import { listSimMessages, simulateInbound } from "~/modules/messenger/simulator/chat.server";
import { SimulatorTransport } from "~/modules/messenger/simulator/transport.server";
import type { ChannelCapabilities, InboundEvent, InboundResult, OutAction } from "~/modules/messenger/types";
import type { TestEnv } from "../../helpers";
import { OWNER_IDS, SENDER, assertTelegramSafeActions, clock } from "../core/helpers";

/** Симулятор, який додатково перевіряє дії за правилами Telegram (HTML, дані кнопок) — те саме ядро піде й у Telegram. */
class CheckedSimulatorTransport extends SimulatorTransport {
  override async deliver(address: string, actions: readonly OutAction[]): Promise<Array<number | null>> {
    try {
      assertTelegramSafeActions(actions);
    } catch (e) {
      console.error(`TELEGRAM_RULE_VIOLATION: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    }
    return super.deliver(address, actions);
  }
}

/** Вихідне повідомлення симулятора (payload рядка messenger_sim_messages). */
export interface SimOut {
  id: number;
  messageId: number;
  kind: string;
  html: string;
  buttons: Array<Array<{ text: string; callback?: string; url?: string }>>;
  protect: boolean;
  forceReply: { placeholder: string } | null;
  replyKeyboard: unknown;
  /** Документ: ім'я, тип, розмір, base64. */
  name?: string;
  contentType?: string;
  size?: number;
  data?: string | null;
  caption?: string | null;
  status?: string;
  text?: string;
  deleted: boolean;
  /** Час останньої зміни (редагування або створення) — для «поточного вигляду» чату. */
  changedAt: number;
}

export interface BotChat {
  address: string;
  /** Подія з чату (текст / команда / натискання) — через simulateInbound. */
  send(event: InboundEvent): Promise<InboundResult>;
  text(value: string): Promise<InboundResult>;
  command(name: string, args?: string): Promise<InboundResult>;
  /** Натискання кнопки з даними data під повідомленням messageId (типово — останнє повідомлення з цією кнопкою). */
  tap(data: string, messageId?: number | null): Promise<InboundResult>;
  /** Натискання кнопки за текстом (останнє повідомлення з такою кнопкою). */
  press(match: string | RegExp): Promise<InboundResult>;
  /** Усі вихідні повідомлення чату (без вхідних). */
  outgoing(): Promise<SimOut[]>;
  /** Останнє вихідне повідомлення / документ / відповідь на кнопку (за порядком створення). */
  last(kind?: string): Promise<SimOut>;
  /** Повідомлення, змінене останнім (нове або відредаговане натисканням) — те, що людина бачить щойно. */
  latest(): Promise<SimOut>;
  /** Повідомлення за номером у чаті. */
  message(messageId: number): Promise<SimOut>;
  /** Вихідні після певного id рядка. */
  since(rowId: number): Promise<SimOut[]>;
  /** Id останнього рядка чату (для since). */
  mark(): Promise<number>;
}

export interface OrdersHarness {
  env: TestEnv;
  deps: CoreDeps;
  time: ReturnType<typeof clock>;
  chat(address: string): BotChat;
  link(actor: Actor, address: string): Promise<BotChat>;
}

function toOut(row: { id: number; messageId: number; payload: Record<string, unknown>; deletedAt: Date | null; createdAt: Date; editedAt: Date | null }): SimOut {
  const p = row.payload;
  return {
    id: row.id,
    messageId: row.messageId,
    kind: String(p.kind),
    html: typeof p.html === "string" ? p.html : "",
    buttons: (p.buttons as SimOut["buttons"]) ?? [],
    protect: Boolean(p.protect),
    forceReply: (p.forceReply as SimOut["forceReply"]) ?? null,
    replyKeyboard: p.replyKeyboard ?? null,
    name: p.name as string | undefined,
    contentType: p.contentType as string | undefined,
    size: p.size as number | undefined,
    data: (p.data as string | null | undefined) ?? undefined,
    caption: (p.caption as string | null | undefined) ?? undefined,
    status: p.status as string | undefined,
    text: p.text as string | undefined,
    deleted: row.deletedAt !== null,
    changedAt: (row.editedAt ?? row.createdAt).getTime(),
  };
}

/**
 * Обв'язка чатів симулятора. opts.carriers — інший реєстр перевізників (та сама база й чати, напр. перевізник без
 * створення накладних); opts.time — спільний годинник із іншою обв'язкою (журнал і обмеження частоти — за одним часом);
 * opts.caps — інші можливості каналу (напр. менша межа розміру документа).
 */
export function harness(
  env: TestEnv,
  opts: { carriers?: CarrierRegistry; time?: ReturnType<typeof clock>; caps?: ChannelCapabilities } = {},
): OrdersHarness {
  const time = opts.time ?? clock();
  const transport = new CheckedSimulatorTransport(env.handle.db, { now: time.now, ...(opts.caps ? { caps: opts.caps } : {}) });
  const base = env.ctx(SYSTEM_ACTOR);
  const deps: CoreDeps = {
    ctx: { ...base, mode: "demo", now: time.now, ...(opts.carriers ? { carriers: opts.carriers } : {}) },
    transport,
    ownerIds: OWNER_IDS,
  };

  function chat(address: string): BotChat {
    const rows = async () => (await listSimMessages(env.handle.db, address, { limit: 2000 })).filter((r) => r.direction === "out");
    const outgoing = async () => (await rows()).map((r) => toOut(r as never));
    const send = async (event: InboundEvent) => {
      time.advance(3_000);
      return simulateInbound(deps, address, SENDER, event);
    };
    const findButton = async (match: (text: string, data: string) => boolean): Promise<{ data: string; messageId: number } | null> => {
      const all = await outgoing();
      for (let i = all.length - 1; i >= 0; i--) {
        const m = all[i]!;
        if (m.kind !== "message" || m.deleted) continue;
        for (const row of m.buttons) for (const b of row) if (b.callback && match(b.text, b.callback)) return { data: b.callback, messageId: m.messageId };
      }
      return null;
    };
    const api: BotChat = {
      address,
      send,
      text: (value) => send({ kind: "text", text: value }),
      command: (name, args = "") => send({ kind: "command", command: name, args }),
      tap: async (data, messageId) => {
        let id = messageId ?? null;
        if (messageId === undefined) id = (await findButton((_t, d) => d === data))?.messageId ?? null;
        return send({ kind: "callback", data, callbackId: `cb-${Math.random().toString(36).slice(2)}`, messageId: id });
      },
      press: async (match) => {
        const test = (t: string) => (typeof match === "string" ? t.includes(match) : match.test(t));
        const found = await findButton((t) => test(t));
        expect(found, `button ${String(match)} in ${address}`).not.toBeNull();
        return send({ kind: "callback", data: found!.data, callbackId: `cb-${Math.random().toString(36).slice(2)}`, messageId: found!.messageId });
      },
      outgoing,
      last: async (kind = "message") => {
        const all = (await outgoing()).filter((m) => m.kind === kind);
        expect(all.length, `no ${kind} in ${address}`).toBeGreaterThan(0);
        return all[all.length - 1]!;
      },
      latest: async () => {
        const all = (await outgoing()).filter((m) => m.kind === "message" && !m.deleted);
        expect(all.length, `no messages in ${address}`).toBeGreaterThan(0);
        return all.reduce((a, b) => (b.changedAt > a.changedAt || (b.changedAt === a.changedAt && b.id > a.id) ? b : a));
      },
      message: async (messageId) => {
        const found = (await outgoing()).find((m) => m.messageId === messageId);
        expect(found, `message ${messageId} in ${address}`).toBeDefined();
        return found!;
      },
      since: async (rowId) => (await outgoing()).filter((m) => m.id > rowId),
      mark: async () => {
        const all = await listSimMessages(env.handle.db, address, { limit: 2000 });
        return all.length > 0 ? all[all.length - 1]!.id : 0;
      },
    };
    return api;
  }

  async function link(actor: Actor, address: string): Promise<BotChat> {
    const { code } = await createLinkCode({ ...deps.ctx, actor });
    const r = await simulateInbound(deps, address, SENDER, { kind: "start", payload: code });
    expect(r.outcome, `link ${actor.id}`).toBe("ok");
    return chat(address);
  }

  return { env, deps, time, chat, link };
}

/** Кнопки повідомлення (усі рядки) → [текст, дані]. */
export function buttonsOf(m: Pick<SimOut, "buttons">): Array<[string, string]> {
  return m.buttons.flat().map((b) => [b.text, b.callback ?? b.url ?? ""]);
}

export function buttonTexts(m: Pick<SimOut, "buttons">): string[] {
  return m.buttons.flat().map((b) => b.text);
}

/** Текст HTML без тегів і з розекранованими сутностями (для пошуку значень). */
export function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

/**
 * Персональні дані вигаданих демо-замовлень (app/db/seed/demo-data.ts): імена, вулиці, міста, індекси, телефони,
 * email — їх НЕ має бути в списках, картках, підсумках масових операцій тощо.
 */
export const DEMO_PII = [
  "Hoffmann",
  "Lena",
  "Musterstraße",
  "Berlin",
  "10115",
  "1512",
  "Nowak",
  "Przykładowa",
  "Warszawa",
  "Smith",
  "London",
  "Camille",
  "Lyon",
  "Johnson",
  "Austin",
  "Rossi",
  "Milano",
  "de Vries",
  "Amsterdam",
  "García",
  "Madrid",
  "Haddad",
  "Dubai",
  "Petrov",
  "Tremblay",
  "Ottawa",
  "Wagner",
  "München",
  "Lindqvist",
  "Keller",
  "Wien",
  "Probegasse",
  "example.com",
  "@",
];

/** id (uuid) у тексті й даних кнопок — випадкові hex-символи, не персональні дані. */
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Жодного значення DEMO_PII у тексті. id (uuid, напр. у даних кнопок «o:c:<uuid>») спершу замінюються: випадковий
 * uuid міг містити «1512» — фрагмент вигаданого телефону — і тест зрідка падав (фінальний огляд, C §2).
 */
export function expectNoPii(text: string, context = ""): void {
  const scrubbed = text.replace(UUID_ANYWHERE, "<uuid>");
  for (const value of DEMO_PII) expect(scrubbed, `${context}: «${value}»`).not.toContain(value);
}

/** Тексти всіх потоків PDF (FlateDecode розпаковано) — шрифти, карта ToUnicode, об'єкти. */
export function pdfStreams(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes).toString("latin1");
  const out: string[] = [raw];
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    const chunk = Buffer.from(raw.slice(start, end).replace(/\r?\n$/, ""), "latin1");
    try {
      out.push(inflateSync(chunk).toString("latin1"));
    } catch {
      // не стиснений потік (або дані шрифту) — пропускаємо
    }
  }
  return out.join("\n");
}

/** Кодові точки з карти ToUnicode (bfchar / bfrange) у верхньому регістрі hex. */
export function toUnicodeHas(streams: string, ch: string): boolean {
  const hex = ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
  return new RegExp(`<${hex}>`, "i").test(streams);
}
