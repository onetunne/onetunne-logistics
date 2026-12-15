/**
 * Етап 8 (S8-1A): спільні помічники тестів ядра бота. Дані вигадані: адреси чатів — вигадані числа або "sim-…",
 * користувачі — демо-актори або вигадані id Shopify. Справжній Telegram не викликається (транспорт — запис у пам'ять або
 * симулятор у базі).
 */
import { and, desc, eq } from "drizzle-orm";
import { expect } from "vitest";
import { messengerConfirmations, messengerJournal, messengerLinks, staffMembers } from "~/db/schema";
import { makeActor, SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { processInbound, type CoreDeps } from "~/modules/messenger/core.server";
import { createLinkCode, getActiveLinkByAddress } from "~/modules/messenger/links.server";
import { getScreen, registerAction, registerScreen } from "~/modules/messenger/registry";
import { registerBuiltinScreens } from "~/modules/messenger/screens/index.server";
import { SIMULATOR_CAPS } from "~/modules/messenger/simulator/transport.server";
import type {
  ActionDefinition,
  ChannelCapabilities,
  InboundEnvelope,
  InboundEvent,
  InboundSender,
  MessengerTransport,
  OutAction,
  Screen,
} from "~/modules/messenger/types";
import { updateSetting } from "~/modules/settings/settings.server";
import type { AppMode } from "~/server/types";
import { OWNER, type TestEnv } from "../../helpers";
import { parseTelegramHtml } from "../telegram/bot-api-rules";

export const DEMO_OWNER = makeActor({ id: "demo-owner", displayName: "Demo Owner", role: "owner" });
export const DEMO_STAFF = makeActor({ id: "demo-staff", displayName: "Demo Staff", role: "staff" });

/** Робочий режим: вигадані користувачі Shopify (власник — за OWNER_IDS, працівник — рядок staff_members). */
export const OWNER_SUB = "9100000001";
export const STAFF_SUB = "9100000002";
export const OWNER_IDS: ReadonlySet<string> = new Set([OWNER_SUB]);
export const SHOP_OWNER = makeActor({ id: `shopify:${OWNER_SUB}`, displayName: "Owner", role: "owner" });
export const SHOP_STAFF = makeActor({ id: `shopify:${STAFF_SUB}`, displayName: "Staff", role: "staff" });

export const SENDER: InboundSender = { externalId: "700000001", label: "@fictional_user", languageCode: "uk" };

/**
 * Те, що справжній Telegram відхилив би в діях ядра (незалежно від транспорту): HTML тексту / підпису, який не розбирається
 * за правилами parse_mode HTML (не екрановані «<», «&», «>», непідтримувані теги), дані кнопки поза 1–64 байтами.
 * Довжину тексту не перевіряємо — транспорт Telegram ділить довгий текст (≤ 4096) і обрізає підпис (≤ 1024).
 */
export function assertTelegramSafeActions(actions: readonly OutAction[]): void {
  for (const a of actions) {
    const html = a.kind === "message" || a.kind === "edit" ? a.html : a.kind === "photo" || a.kind === "document" ? a.caption : undefined;
    if (html) parseTelegramHtml(html);
    if (a.kind === "album") {
      // T84: альбом — 2–10 фото (одне — окремим фото; транспорт це робить сам), підписи — HTML, кнопок немає.
      if (a.photos.length < 1 || a.photos.length > 10) throw new Error(`album of ${a.photos.length} photos (Telegram: 2-10; one — sendPhoto)`);
      for (const p of a.photos) {
        if (!/^https:\/\//.test(p.url)) throw new Error("album photo URL must be https://");
        if (p.caption) parseTelegramHtml(p.caption);
      }
    }
    const buttons = a.kind === "message" || a.kind === "edit" || a.kind === "photo" || a.kind === "document" ? (a.buttons ?? []) : [];
    for (const b of buttons.flat()) {
      if (typeof b.callback === "string") {
        const bytes = Buffer.byteLength(b.callback, "utf8");
        if (bytes < 1 || bytes > 64) throw new Error(`callback data of «${b.text}» is ${bytes} bytes (Telegram: 1-64)`);
      }
    }
  }
}

/** Транспорт, що лише записує доставлені дії (id повідомлень — зростаючі числа); дії — суворо за правилами Telegram. */
export class RecordingTransport implements MessengerTransport {
  readonly channel = "telegram" as const;
  deliveries: Array<{ address: string; actions: OutAction[] }> = [];
  failNext = false;
  private next = 100;
  constructor(readonly caps: ChannelCapabilities = SIMULATOR_CAPS) {}

  async deliver(address: string, actions: readonly OutAction[]): Promise<Array<number | null>> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("transport down (test)");
    }
    try {
      assertTelegramSafeActions(actions);
    } catch (e) {
      // Ядро ковтає помилки доставки (safeDeliver) — порушення має бути видно в звіті тестів.
      console.error(`TELEGRAM_RULE_VIOLATION: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    }
    this.deliveries.push({ address, actions: [...actions] });
    return actions.map((a) => (a.kind === "message" || a.kind === "document" ? ++this.next : null));
  }

  /** Усі дії, доставлені в чат (або в усі чати). */
  sent(address?: string): OutAction[] {
    return this.deliveries.filter((d) => address === undefined || d.address === address).flatMap((d) => d.actions);
  }

  reset(): void {
    this.deliveries = [];
  }
}

let seq = 0;
export const nextUpdateId = () => 50_000 + ++seq;

export const ev = {
  text: (text: string): InboundEvent => ({ kind: "text", text }),
  command: (command: string, args = ""): InboundEvent => ({ kind: "command", command, args }),
  start: (payload: string | null = null): InboundEvent => ({ kind: "start", payload }),
  callback: (data: string, messageId: number | null = null): InboundEvent => ({ kind: "callback", data, callbackId: `cb-${++seq}`, messageId }),
  voice: (): InboundEvent => ({ kind: "voice", durationSec: 3 }),
  unsupported: (): InboundEvent => ({ kind: "unsupported" }),
};

export function envelope(
  address: string,
  event: InboundEvent,
  opts: { updateId?: number | null; chatType?: InboundEnvelope["chatType"]; sender?: InboundSender; at?: Date } = {},
): InboundEnvelope {
  return {
    channel: "telegram",
    updateId: opts.updateId === undefined ? nextUpdateId() : opts.updateId,
    address,
    chatType: opts.chatType ?? "private",
    sender: opts.sender ?? SENDER,
    event,
    receivedAt: opts.at ?? new Date(),
  };
}

/** Керований годинник тестів. */
export function clock(start: Date = new Date()) {
  let t = start.getTime();
  return {
    now: () => new Date(t),
    advance: (ms: number) => {
      t += ms;
    },
    set: (d: Date) => {
      t = d.getTime();
    },
  };
}

export function makeDeps(
  env: TestEnv,
  opts: { mode?: AppMode; transport?: MessengerTransport; now?: () => Date; ownerIds?: ReadonlySet<string> } = {},
): CoreDeps {
  const base = env.ctx(SYSTEM_ACTOR);
  return {
    ctx: { ...base, mode: opts.mode ?? "demo", now: opts.now ?? base.now },
    transport: opts.transport ?? new RecordingTransport(),
    ownerIds: opts.ownerIds ?? OWNER_IDS,
  };
}

/** Прив'язує актора до чату справжнім потоком: код у «застосунку» → /start <код> у чаті. Повертає id прив'язки. */
export async function linkChat(deps: CoreDeps, actor: Actor, address: string, sender: InboundSender = SENDER): Promise<string> {
  const { code } = await createLinkCode({ ...deps.ctx, actor });
  const r = await processInbound(deps, envelope(address, ev.start(code), { sender }));
  expect(r.outcome, `link ${actor.id}`).toBe("ok");
  const row = await getActiveLinkByAddress(deps.ctx.db, "telegram", address);
  expect(row?.actorId).toBe(actor.id);
  return row!.id;
}

export async function setPolicy(env: TestEnv, value: { enabled?: boolean; personalData?: "on_request" | "off"; allowStaff?: boolean }): Promise<void> {
  const r = await updateSetting(env.handle.db, OWNER, "telegram", { enabled: true, personalData: "on_request", allowStaff: true, ...value });
  expect(r.ok).toBe(true);
}

export async function addStaff(env: TestEnv, sub: string, opts: { active?: boolean; revoke?: string[]; grant?: string[] } = {}): Promise<void> {
  await env.handle.db
    .insert(staffMembers)
    .values({ shopifyUserId: sub, displayName: `Fictional staff ${sub}`, role: "staff", active: opts.active ?? true, permissionOverrides: { grant: opts.grant ?? [], revoke: opts.revoke ?? [] } })
    .onConflictDoUpdate({
      target: staffMembers.shopifyUserId,
      set: { active: opts.active ?? true, permissionOverrides: { grant: opts.grant ?? [], revoke: opts.revoke ?? [] } },
    });
}

/** Підміняє / додає екран (спершу реєструються справжні екрани — інакше ядро пізніше впаде на дублікаті). */
export function useScreen(screen: Screen): void {
  registerBuiltinScreens();
  registerScreen(screen, { replace: true });
}

export function useAction<P extends Record<string, unknown>>(def: ActionDefinition<P>): void {
  registerBuiltinScreens();
  registerAction(def, { replace: true });
}

export function hasScreen(ns: string): boolean {
  registerBuiltinScreens();
  return getScreen(ns) !== undefined;
}

/** Останні рядки журналу (новіші — першими). */
export async function journalRows(env: TestEnv, limit = 20) {
  return env.handle.db.select().from(messengerJournal).orderBy(desc(messengerJournal.id)).limit(limit);
}

export async function lastJournal(env: TestEnv) {
  const [row] = await journalRows(env, 1);
  return row!;
}

export async function confirmationRow(env: TestEnv, id: string) {
  const [row] = await env.handle.db.select().from(messengerConfirmations).where(eq(messengerConfirmations.id, id));
  return row!;
}

export async function linkRow(env: TestEnv, id: string) {
  const [row] = await env.handle.db.select().from(messengerLinks).where(eq(messengerLinks.id, id));
  return row!;
}

export async function activeLinks(env: TestEnv, actorId: string) {
  return env.handle.db.select().from(messengerLinks).where(and(eq(messengerLinks.actorId, actorId), eq(messengerLinks.status, "active")));
}

/** HTML / тексти дій (повідомлення, редагування, відповіді на кнопку, підписи документів). */
export function texts(actions: readonly OutAction[]): string[] {
  return actions.flatMap((a) => {
    if (a.kind === "message" || a.kind === "edit") return [a.html];
    if (a.kind === "answer") return a.text ? [a.text] : [];
    if (a.kind === "document") return a.caption ? [a.caption] : [];
    return [];
  });
}

export function joined(actions: readonly OutAction[]): string {
  return texts(actions).join("\n");
}

/** Дані кнопки з текстом (у першому повідомленні з кнопками). */
export function buttonData(actions: readonly OutAction[], predicate: (text: string) => boolean): string | null {
  for (const a of actions) {
    if ((a.kind === "message" || a.kind === "edit") && a.buttons) {
      for (const row of a.buttons) for (const b of row) if (b.callback && predicate(b.text)) return b.callback;
    }
  }
  return null;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
