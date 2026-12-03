/**
 * Етап 8 (S8-1A): канал-незалежні помічники відображення для ВСІХ екранів бота (docs/stage8-design.md §5.6, §7).
 *
 * - HTML — лише підмножина b / i / code / a (Telegram parse_mode HTML, T96/T99; майбутній WhatsApp-транспорт перетворить
 *   її сам). КОЖНЕ значення з даних (назви товарів, коди, введений текст, переклади) проходить через esc().
 * - Поділ довгого тексту на частини (≤ maxTextLength) — справа транспорту; тут — лише межі кнопок (рядки × колонки).
 * - Списки — по MESSENGER_LIMITS.listPageSize рядків, сторінки «‹ ›» (номер сторінки — останній аргумент маршруту).
 * - Маскування персональних даних для режиму telegram.personalData = "off" (maskPostal «10•••», maskPhone «+38•••••12»,
 *   last4 «•••1234» для номера накладної / трек-номера, maskText «К•••»).
 *
 * Чистий модуль (без бази й мережі); типи BotRequest — лише для помічників відповіді.
 */
import type { TFunction } from "~/i18n";
import type { Locale } from "~/i18n/types";
import { formatDate, formatDateTime } from "~/lib/format";
import { encodeRoute, NS, VERBS } from "./callbacks";
import { MESSENGER_LIMITS, type MessengerOutcome, type PersonalDataMode } from "./constants";
import type { BotReply, BotRequest, ChannelCapabilities, JournalNote, OutAction, OutButton } from "./types";

// ---------------------------------------------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------------------------------------------

/** Екранування для HTML-підмножини каналу: & < > " (T99: &lt; &gt; &amp; &quot;). */
export function esc(value: string | number | null | undefined): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function bold(value: string | number | null | undefined): string {
  return `<b>${esc(value)}</b>`;
}

export function italic(value: string | number | null | undefined): string {
  return `<i>${esc(value)}</i>`;
}

export function code(value: string | number | null | undefined): string {
  return `<code>${esc(value)}</code>`;
}

/** Посилання лише https:// (застосунок, Shopify) або tg:// — інакше просто текст. */
export function link(url: string, text: string): string {
  if (!/^(https:\/\/|tg:\/\/)/i.test(url)) return esc(text);
  return `<a href="${esc(url)}">${esc(text)}</a>`;
}

/** Обрізає текст до max символів (кодових точок) з «…». */
export function truncate(value: string, max: number): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  if (max <= 1) return "…".slice(0, Math.max(0, max));
  return `${chars.slice(0, max - 1).join("")}…`;
}

/** Рядок «Підпис: значення» (значення жирним; порожнє → «—»). Обидві частини екрануються. */
export function kv(label: string, value: string | number | null | undefined): string {
  const shown = value === null || value === undefined || value === "" ? "—" : value;
  return `${esc(label)}: <b>${esc(shown)}</b>`;
}

/**
 * Картка: заголовок (звичайний текст — екранується) і рядки, ВЖЕ у форматі HTML (kv / esc / bold); null, false і
 * порожні рядки пропускаються.
 */
export function card(title: string, lines: ReadonlyArray<string | null | undefined | false>): string {
  const body = lines.filter((l): l is string => typeof l === "string" && l.length > 0);
  return [bold(title), ...body].join("\n");
}

/** Дата й час для повідомлень — Europe/Kyiv (як в інтерфейсі застосунку, lib/format). */
export function formatDateKyiv(value: Date | string | null | undefined, locale: Locale): string {
  return formatDateTime(value, locale);
}

/** Лише дата (Europe/Kyiv). */
export function formatDayKyiv(value: Date | string | null | undefined, locale: Locale): string {
  return formatDate(value, locale);
}

// ---------------------------------------------------------------------------------------------------------------
// Кнопки
// ---------------------------------------------------------------------------------------------------------------

export function button(text: string, callback: string): OutButton {
  return { text, callback };
}

/** Кнопка-посилання (лише https:// — застосунок / Shopify). */
export function urlButton(text: string, url: string): OutButton {
  if (!/^https:\/\//i.test(url)) throw new Error("messenger: url buttons accept https:// links only");
  return { text, url };
}

/** «⬅️ Назад» до маршруту (типово — головне меню). */
export function backButton(t: TFunction, route: string = encodeRoute(NS.menu, VERBS.entry)): OutButton {
  return { text: t("bot.common.back"), callback: route };
}

/** «🏠 Меню» — головне меню. */
export function menuButton(t: TFunction): OutButton {
  return { text: t("bot.common.menu"), callback: encodeRoute(NS.menu, VERBS.entry) };
}

/** Дієслово екрана меню «Приховати повідомлення» (кнопка під персональними даними; видаляє повідомлення з кнопкою). */
export const HIDE_VERB = "hide";

/** «🙈 Приховати» — видалити повідомлення, під яким кнопка (дані доставки, §5.6). */
export function hideButton(t: TFunction): OutButton {
  return { text: t("bot.common.hide"), callback: encodeRoute(NS.menu, HIDE_VERB) };
}

/**
 * Розкладає кнопки по рядках: ≤ perRow (і ≤ caps.maxButtonsPerRow) у рядку, ≤ caps.maxButtonRows рядків. Зайві кнопки
 * відкидаються (екран не повинен давати більше — список має сторінки).
 */
export function layoutButtons(buttons: readonly OutButton[], caps: ChannelCapabilities, perRow = 2): OutButton[][] {
  const width = Math.max(1, Math.min(perRow, caps.maxButtonsPerRow));
  const rows: OutButton[][] = [];
  for (let i = 0; i < buttons.length && rows.length < caps.maxButtonRows; i += width) rows.push(buttons.slice(i, i + width));
  return rows;
}

/**
 * Приводить готові рядки кнопок до меж каналу: широкий рядок ділиться, порожні прибираються; якщо рядків забагато —
 * лишаються перші (max − 1) і ОСТАННІЙ (зазвичай навігація «Назад / Меню»).
 */
export function fitButtonRows(rows: ReadonlyArray<readonly OutButton[]>, caps: ChannelCapabilities): OutButton[][] {
  const width = Math.max(1, caps.maxButtonsPerRow);
  const out: OutButton[][] = [];
  for (const row of rows) for (let i = 0; i < row.length; i += width) out.push(row.slice(i, i + width));
  const max = Math.max(1, caps.maxButtonRows);
  if (out.length <= max) return out;
  return [...out.slice(0, max - 1), out[out.length - 1]!];
}

// ---------------------------------------------------------------------------------------------------------------
// Сторінки списків
// ---------------------------------------------------------------------------------------------------------------

export interface Paged<T> {
  items: T[];
  /** Номер сторінки з 0 (у межах). */
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
}

/** Номер сторінки з аргументу маршруту: невід'ємне ціле, інакше 0. */
export function parsePage(arg: string | undefined): number {
  if (!arg || !/^\d{1,4}$/.test(arg)) return 0;
  return Number(arg);
}

/** Одна сторінка списку (номер обмежується наявними сторінками). */
export function paginate<T>(all: readonly T[], page: number, pageSize: number = MESSENGER_LIMITS.listPageSize): Paged<T> {
  const size = Math.max(1, pageSize);
  const pageCount = Math.max(1, Math.ceil(all.length / size));
  const p = Math.min(Math.max(0, Math.trunc(page)), pageCount - 1);
  return { items: all.slice(p * size, p * size + size), page: p, pageCount, total: all.length, pageSize: size };
}

/** «Сторінка 2 з 5» (порожньо, якщо сторінка одна). */
export function pageLabel(t: TFunction, page: number, pageCount: number): string {
  return pageCount > 1 ? t("bot.common.page", { page: page + 1, pages: pageCount }) : "";
}

/**
 * Кнопки «‹ ›» сторінок списку: маршрут ns:verb[:args…]:<сторінка> (сторінка — останній аргумент). Порожній масив,
 * якщо сторінка одна.
 */
export function pagerRow(
  t: TFunction,
  route: { ns: string; verb: string; args?: ReadonlyArray<string | number> },
  page: number,
  pageCount: number,
): OutButton[] {
  const row: OutButton[] = [];
  const args = route.args ?? [];
  if (page > 0) row.push({ text: t("bot.common.prev"), callback: encodeRoute(route.ns, route.verb, ...args, page - 1) });
  if (page < pageCount - 1) row.push({ text: t("bot.common.next"), callback: encodeRoute(route.ns, route.verb, ...args, page + 1) });
  return row;
}

// ---------------------------------------------------------------------------------------------------------------
// Персональні дані (§5.6): у режимі "off" — лише замасковані значення
// ---------------------------------------------------------------------------------------------------------------

const MASK = "•••";

/** Індекс: перші 2 символи + «•••» («10•••»); коротший — «•••»; порожній — «—». */
export function maskPostal(value: string | null | undefined): string {
  const v = (value ?? "").trim();
  if (!v) return "—";
  const chars = Array.from(v);
  return chars.length <= 2 ? MASK : `${chars.slice(0, 2).join("")}${MASK}`;
}

/** Телефон: «+» (якщо є), перші 2 і останні 2 цифри («+38•••••12»); менше 5 цифр — «•••»; порожній — «—». */
export function maskPhone(value: string | null | undefined): string {
  const v = (value ?? "").trim();
  if (!v) return "—";
  const digits = v.replace(/\D/g, "");
  if (digits.length < 5) return MASK;
  return `${v.startsWith("+") ? "+" : ""}${digits.slice(0, 2)}•••••${digits.slice(-2)}`;
}

/** Номер накладної / трек-номер: лише останні 4 символи («•••1234»); коротший — «•••»; порожній — «—». */
export function last4(value: string | null | undefined): string {
  const v = (value ?? "").trim();
  if (!v) return "—";
  const chars = Array.from(v);
  return chars.length <= 4 ? MASK : `${MASK}${chars.slice(-4).join("")}`;
}

/** Ім'я / вулиця / місто: перша літера + «•••» («К•••»); порожнє — «—». */
export function maskText(value: string | null | undefined): string {
  const v = (value ?? "").trim();
  if (!v) return "—";
  return `${Array.from(v)[0]}${MASK}`;
}

/**
 * Значення персональних даних за політикою: on_request — як є (екран показує його ЛИШЕ на явний запит кнопкою, з
 * protect: true); off — замасковане.
 */
export function personalValue(mode: PersonalDataMode, value: string | null | undefined, mask: (v: string | null | undefined) => string): string {
  if (mode === "off") return mask(value);
  const v = (value ?? "").trim();
  return v ? v : "—";
}

// ---------------------------------------------------------------------------------------------------------------
// Відповіді екранів
// ---------------------------------------------------------------------------------------------------------------

/** Запис журналу відповіді (назва дії — латиниця «<простір>.<дієслово>», напр. "o.num"). */
export function note(action: string, outcome: MessengerOutcome = "ok", target?: { type: JournalNote["targetType"]; id: string }): JournalNote {
  return target?.type ? { action, outcome, targetType: target.type, targetId: target.id } : { action, outcome };
}

export function reply(actions: OutAction[], journal: JournalNote): BotReply {
  return { actions, journal };
}

/** Нове повідомлення (HTML уже екрановано) з кнопками. */
export function messageReply(
  html: string,
  journal: JournalNote,
  opts: { buttons?: OutButton[][]; protect?: boolean; replyKeyboard?: { rows: string[][]; placeholder?: string } | "remove" } = {},
): BotReply {
  return {
    actions: [
      {
        kind: "message",
        html,
        ...(opts.buttons && opts.buttons.length > 0 ? { buttons: opts.buttons } : {}),
        ...(opts.protect ? { protect: true } : {}),
        ...(opts.replyKeyboard ? { replyKeyboard: opts.replyKeyboard } : {}),
      },
    ],
    journal,
  };
}

/**
 * Telegram: у повідомлення лише ОДНА розмітка відповіді (T71) — постійна клавіатура (або її прибирання) не може бути
 * разом з inline-кнопками чи ForceReply (транспорт тоді відкинув би клавіатуру). Таке повідомлення ділиться: спершу
 * коротке повідомлення з клавіатурою (texts.shown / texts.removed — звичайний текст), потім оригінал без неї (кнопки,
 * confirmationId, protect і forceReply лишаються в ньому). Ядро застосовує це до всіх своїх доставок.
 */
export function separateReplyKeyboards(actions: readonly OutAction[], texts: { shown: string; removed: string }): OutAction[] {
  const out: OutAction[] = [];
  for (const a of actions) {
    if (a.kind === "message" && a.replyKeyboard && ((a.buttons && a.buttons.length > 0) || a.forceReply)) {
      const { replyKeyboard, ...rest } = a;
      out.push({ kind: "message", html: esc(replyKeyboard === "remove" ? texts.removed : texts.shown), replyKeyboard, ...(a.silent ? { silent: true } : {}) });
      out.push(rest);
    } else {
      out.push(a);
    }
  }
  return out;
}

/**
 * Навігація: натискання кнопки → редагування ТОГО САМОГО повідомлення (якщо канал уміє й id відомий), інакше — нове
 * повідомлення. Для персональних даних (protect) і постійної клавіатури — лише messageReply (редагування їх не несе).
 */
export function respond(req: Pick<BotRequest, "event" | "messageId" | "caps">, html: string, buttons: OutButton[][] | undefined, journal: JournalNote): BotReply {
  const rows = buttons && buttons.length > 0 ? fitButtonRows(buttons, req.caps) : undefined;
  if (req.event.kind === "callback" && req.messageId !== null && req.caps.supportsEdit) {
    return { actions: [{ kind: "edit", messageId: req.messageId, html, ...(rows ? { buttons: rows } : {}) }], journal };
  }
  return { actions: [{ kind: "message", html, ...(rows ? { buttons: rows } : {}) }], journal };
}
