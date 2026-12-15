/**
 * Етап 8 (S8-1A): транспорт демо-симулятора чату (docs/stage8-design.md §11). Замість Telegram API дії ядра пишуться в
 * messenger_sim_messages (лише адреси "sim-…", CHECK у базі): повідомлення — новий рядок із номером у межах чату
 * (зростає, як message_id Telegram), редагування / видалення змінюють рядок, відповіді на кнопку з текстом — рядок
 * виду "answer" (сповіщення-підказка), документи — base64 у payload лише до 2 МБ (інакше опис із розміром і
 * "too_large"). Видалення («🙈 Приховати») позначає рядок і стирає збережений вміст (текст, підпис, base64 файлу — B8).
 * Фото (комплектація) — рядок виду "photo": адреса https:// і підпис (файл не завантажується — у демо фото товарів зазвичай
 * немає, сторінка тоді показує лише підпис). Альбом (OutAlbum, ≤ 10 фото) — рядок "photo" на кожне фото з позначкою
 * album (як у Telegram: альбом — кілька повідомлень-фото без кнопок); запасного завантаження файлу симулятор не потребує
 * (мережі немає, відмов каналу немає).
 * Ніколи не звертається до мережі. Межі — ті самі числа, що в Telegram (§2).
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { messengerSimMessages } from "~/db/schema";
import { TELEGRAM_CAPABILITIES } from "~/integrations/telegram/limits";
import type { MessengerChannel } from "../constants";
import type { ChannelCapabilities, MessengerTransport, OutAction, OutAlbum, OutDocument, OutEdit, OutMessage, OutPhoto } from "../types";

/** Адреса чату симулятора (той самий шаблон, що CHECK messenger_sim_messages_address_chk). */
export const SIM_ADDRESS_RE = /^sim-[a-z0-9-]{1,40}$/;
/** Документ до цього розміру зберігається в payload (base64) для завантаження; більший — лише опис. */
export const SIM_DOCUMENT_INLINE_MAX_BYTES = 2 * 1024 * 1024;

/** Можливості симулятора — ТІ САМІ, що в транспорту Telegram (S8-1B; docs/stage8-design.md §2, §6). */
export const SIMULATOR_CAPS: ChannelCapabilities = TELEGRAM_CAPABILITIES;

export function isSimulatorAddress(address: string): boolean {
  return SIM_ADDRESS_RE.test(address);
}

export type SimDirection = "in" | "out";

function rowsOf(result: unknown): Record<string, unknown>[] {
  const r = result as { rows?: Record<string, unknown>[] } | Record<string, unknown>[];
  return Array.isArray(r) ? r : (r.rows ?? []);
}

function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null;
  return (err?.code ?? err?.cause?.code) === "23505";
}

/** Додає повідомлення в чат симулятора з наступним номером у межах чату. Повертає номер. */
export async function appendSimMessage(db: DbOrTx, address: string, direction: SimDirection, payload: Record<string, unknown>, now: Date): Promise<number> {
  if (!isSimulatorAddress(address)) throw new Error("messenger simulator: not a simulator address");
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await db.execute(sql`
        insert into ${messengerSimMessages} (address, direction, message_id, payload, created_at)
        select ${address}, ${direction}, coalesce(max(${messengerSimMessages.messageId}), 0) + 1, ${JSON.stringify(payload)}::jsonb, ${now.toISOString()}::timestamptz
        from ${messengerSimMessages}
        where ${messengerSimMessages.address} = ${address}
        returning message_id`);
      const id = Number(rowsOf(result)[0]?.message_id);
      if (!Number.isSafeInteger(id) || id < 1) throw new Error("messenger simulator: no message id");
      return id;
    } catch (e) {
      // Паралельне повідомлення в той самий чат (PostgreSQL) — повтор з наступним номером.
      if (isUniqueViolation(e) && attempt < 5) continue;
      throw e;
    }
  }
}

function messagePayload(a: OutMessage): Record<string, unknown> {
  return {
    kind: "message",
    html: a.html,
    buttons: a.buttons ?? [],
    protect: Boolean(a.protect),
    silent: Boolean(a.silent),
    replyKeyboard: a.replyKeyboard ?? null,
    forceReply: a.forceReply ?? null,
  };
}

/** Фото: адреса лише https:// (інша — не зберігається, лише підпис), підпис ≤ межі каналу. */
function photoPayload(a: OutPhoto, caps: ChannelCapabilities, album = false): Record<string, unknown> {
  const url = /^https:\/\/[^\s"<>]+$/i.test(a.url) && a.url.length <= 2000 ? a.url : null;
  const caption = a.caption ? Array.from(a.caption).slice(0, caps.maxCaptionLength).join("") : null;
  return {
    kind: "photo",
    url,
    caption,
    protect: Boolean(a.protect),
    silent: Boolean(a.silent),
    buttons: a.buttons ?? [],
    ...(album ? { album: true } : {}),
  };
}

/** Найбільше фото альбому (Telegram sendMediaGroup, T84). */
const SIM_ALBUM_MAX = 10;

/** Фото альбому як окремі OutPhoto (без кнопок; ≤ 10). */
function albumPhotos(a: OutAlbum): OutPhoto[] {
  return a.photos.slice(0, SIM_ALBUM_MAX).map((p) => ({
    kind: "photo",
    url: p.url,
    ...(p.caption ? { caption: p.caption } : {}),
    ...(a.protect ? { protect: true } : {}),
    ...(a.silent ? { silent: true } : {}),
  }));
}

function documentPayload(a: OutDocument, caps: ChannelCapabilities): Record<string, unknown> {
  const size = a.file.bytes.byteLength;
  const inline = size <= SIM_DOCUMENT_INLINE_MAX_BYTES && size <= caps.maxDocumentBytes;
  return {
    kind: "document",
    name: a.file.name,
    contentType: a.file.contentType,
    size,
    caption: a.caption ?? null,
    protect: Boolean(a.protect),
    buttons: a.buttons ?? [],
    status: inline ? "stored" : "too_large",
    data: inline ? Buffer.from(a.file.bytes).toString("base64") : null,
  };
}

export class SimulatorTransport implements MessengerTransport {
  readonly channel: MessengerChannel = "telegram";
  readonly caps: ChannelCapabilities;
  private readonly now: () => Date;

  constructor(
    private readonly db: DbOrTx,
    opts: { now?: () => Date; caps?: ChannelCapabilities } = {},
  ) {
    this.now = opts.now ?? (() => new Date());
    this.caps = opts.caps ?? SIMULATOR_CAPS;
  }

  async deliver(address: string, actions: readonly OutAction[]): Promise<Array<number | null>> {
    if (!isSimulatorAddress(address)) throw new Error("messenger simulator: not a simulator address");
    const ids: Array<number | null> = [];
    for (const a of actions) {
      switch (a.kind) {
        case "message":
          ids.push(await appendSimMessage(this.db, address, "out", messagePayload(a), this.now()));
          break;
        case "document":
          ids.push(await appendSimMessage(this.db, address, "out", documentPayload(a, this.caps), this.now()));
          break;
        case "photo":
          ids.push(await appendSimMessage(this.db, address, "out", photoPayload(a, this.caps), this.now()));
          break;
        case "album": {
          // Як sendMediaGroup: кожне фото — окреме повідомлення; повертається номер першого.
          const photos = albumPhotos(a);
          let first: number | null = null;
          for (const photo of photos) {
            const id = await appendSimMessage(this.db, address, "out", photoPayload(photo, this.caps, photos.length > 1), this.now());
            first ??= id;
          }
          ids.push(first);
          break;
        }
        case "answer":
          if (a.text) await appendSimMessage(this.db, address, "out", { kind: "answer", text: a.text, alert: Boolean(a.alert) }, this.now());
          ids.push(null);
          break;
        case "edit":
          await this.edit(address, a);
          ids.push(null);
          break;
        case "delete":
          await this.delete(address, a.messageId);
          ids.push(null);
          break;
        default:
          ids.push(null); // typing — у симуляторі нічого
      }
    }
    return ids;
  }

  /**
   * Як deleteMessage: рядок позначено видаленим, а вміст (HTML повідомлення, підпис і base64 документа) стерто — у демо-базі
   * не лишається прихованих персональних даних (B8). Кнопки, вид і постійна клавіатура лишаються (сторінка симулятора
   * будує з них поточну клавіатуру й підписи натискань).
   */
  private async delete(address: string, messageId: number): Promise<void> {
    const [row] = await this.db
      .select()
      .from(messengerSimMessages)
      .where(and(eq(messengerSimMessages.address, address), eq(messengerSimMessages.messageId, messageId), isNull(messengerSimMessages.deletedAt)));
    if (!row) return;
    const p = row.payload;
    const blanked: Record<string, unknown> = { ...p };
    if ("html" in p) blanked.html = "";
    if ("caption" in p) blanked.caption = null;
    if ("url" in p) blanked.url = null;
    if ("data" in p) blanked.data = null;
    if ("text" in p) blanked.text = "";
    await this.db
      .update(messengerSimMessages)
      .set({ deletedAt: this.now(), payload: blanked })
      .where(and(eq(messengerSimMessages.id, row.id), isNull(messengerSimMessages.deletedAt)));
  }

  /** Як editMessageText: текст і кнопки замінюються (без кнопок — клавіатура під повідомленням зникає). */
  private async edit(address: string, a: OutEdit): Promise<void> {
    const [row] = await this.db
      .select()
      .from(messengerSimMessages)
      .where(and(eq(messengerSimMessages.address, address), eq(messengerSimMessages.messageId, a.messageId), isNull(messengerSimMessages.deletedAt)));
    if (!row || row.direction !== "out" || row.payload.kind !== "message") return;
    await this.db
      .update(messengerSimMessages)
      .set({ payload: { ...row.payload, html: a.html, buttons: a.buttons ?? [] }, editedAt: this.now() })
      .where(eq(messengerSimMessages.id, row.id));
  }
}
