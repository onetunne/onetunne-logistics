/**
 * Етап 8 (S8-3A; стабілізація перед запуском — пакет M): відправник черги messenger_outbox (docs/stage8-design.md §2
 * T128 / T6, §5.5, §5.6, §10).
 *
 * Прохід:
 *  1. Захоплення ≤ MESSENGER_LIMITS.outboxBatch готових рядків ВІДОМИХ цій версії видів (pending, next_attempt_at ≤ зараз,
 *     kind ∈ OUTBOX_KINDS) — FOR UPDATE SKIP LOCKED + оренда (next_attempt_at = зараз + 5 хв): паралельний відправник їх не
 *     візьме. Рядки виду, якого ця версія не знає (новіша версія під час розгортання), не захоплюються й не позначаються.
 *  2. Події одного виду для однієї прив'язки — ОДНЕ повідомлення-перелік (render.ts); картка комплектації, щоденний звіт,
 *     результат дії й подія прив'язки — окремо. Для пар (прив'язка, вид-перелік) прохід ДОБИРАЄ решту їхніх готових
 *     рядків (D7) тим самим FOR UPDATE SKIP LOCKED з орендою, не більше OUTBOX_GROUP_EXTRA_MAX рядків за прохід.
 *  3. Перед надсиланням ЗНОВУ: прив'язка активна; чат доступний (blocked_at — див. 8); бот увімкнено; актор активний і
 *     дозволений політикою; вид доступний актору; тип увімкнено («Нове замовлення», замінене карткою комплектації, —
 *     «superseded»); канал адреси підключено (deps.connected) → інакше skipped з кодом причини (транспорт не викликається).
 *  4. Текст будується ЗАРАЗ мовою прив'язки з payload (без персональних даних); 22:00–08:00 за Києвом — без звуку; види із
 *     сумами — із protect (огляд B3).
 *  5. Транспорт за адресою (симулятор демо / Telegram; немає — failed «transport_unavailable»). Темп для Telegram (T128)
 *     — планувальник по чатах: ≥ 50 мс між будь-якими запитами; у той самий чат наступний запит — не раніше ніж через
 *     1 с × кількість повідомлень попереднього (альбом із N фото — N с); поки один чат чекає, надсилаються інші. Бюджет
 *     проходу — 20 с (решта — наступним проходом, із ходом).
 *  6. Фото (картка комплектації, RenderedNotification.photos) — ДО тексту, без звуку: 2–10 фото — ОДИН альбом
 *     (sendMediaGroup, підписи), одне — окремим фото. Альбом, який Telegram не прийняв (400), — окремі фото (транспорт
 *     Telegram для адреси cdn.shopify.com, яку не прийнято, завантажує файл сам і надсилає його — photo-download.server.ts);
 *     фото, яке так і не дійшло, лише журналюється (вид і код, БЕЗ адреси). Потім — текст із кнопками.
 *  7. Хід — у error_code рядка (OutboxProgress): «photos.<n>[.single][.resend][.<код>]» або «resend[.<код>]» — n фото
 *     оброблено, single — альбом не прийнято (далі по одному), resend — наступний текст є повтором після невідомого
 *     результату. Повтор після 429, бюджету чи помилки не надсилає вже оброблені фото вдруге; надісланий рядок код очищає.
 *  8. Результат (classifySendError):
 *     - 429 (retry_after, T6) → next_attempt_at = зараз + retry_after без витрати спроби (хід зберігається); інші рядки
 *       цього чату — теж відкладено, інші чати — далі;
 *     - чат недоступний назавжди (403: бота заблоковано / користувача деактивовано / інша заборона; 400 «chat not found»)
 *       → прив'язка позначається blocked_at / blocked_code (links.server.ts), рядок — failed із цим кодом, решта рядків
 *       прив'язки — skipped «chat_blocked» без запитів; черга (enqueue.server.ts) таким прив'язкам нічого не ставить;
 *       будь-яке вхідне оновлення з цього чату знімає позначку (ядро);
 *     - інша відмова 4xx — failed одразу;
 *     - запит точно НЕ надіслано (з'єднання не встановлено: ECONNREFUSED, DNS, TLS тощо; помилка поза Telegram) —
 *       повтор через 30 с · 2^(n−1) (≤ 30 хв), після outboxMaxAttempts — failed;
 *     - результат НЕВІДОМИЙ (тайм-аут після надсилання запиту, обрив з'єднання, 5xx, відповідь без очікуваного вмісту):
 *       фото / альбом вважаються доставленими (не повторюються); текст інформаційного виду НЕ надсилається вдруге
 *       (skipped «uncertain»), текст КРИТИЧНОГО виду (OUTBOX_CRITICAL_KINDS) — ще раз, ОДИН раз, з рядком «🔁 Повторно»
 *       (повторний невідомий результат — skipped «uncertain»).
 *  9. Невизначені надсилання (inflight_at, міграція 0017): ПЕРЕД кожним запитом рядки отримують inflight_at і хід (CAS
 *     status = 'pending' — рядки, уже не pending, з повідомлення вибувають); після певного результату inflight_at
 *     очищається. Рядок, захоплений із inflight_at (процес упав посеред запиту): крок у польоті визначається з ходу — фото
 *     / альбом вважаються доставленими, текст — як невідомий результат у п. 8.
 * 10. Журнал бота kind "notification" на КОЖЕН надісланий / невдалий / пропущений рядок: вид, результат, прив'язка, актор,
 *     ціль outbox (uuid) — БЕЗ тексту.
 *
 * Критичні види (OUTBOX_CRITICAL_KINDS) — те, що не можна мовчки загубити, а позначений повтор нешкідливий:
 *  - picking_card — робота працівника з кнопками (без картки замовлення не зберуть); кнопки ідемпотентні;
 *  - problem_alert — зведення проблем власнику повторюється лише при погіршенні або за інтервалом (загублене — години без
 *    уваги до проблеми);
 *  - action_result — результат дії, яку людина підтвердила й чекає (без нього невідомо, чи виконано).
 * Інші види інформаційні (переліки подій, звіти, подія прив'язки): дубль гірший за пропуск, подробиці — у застосунку.
 *
 * Перекриття під час розгортання (стара версія 818500a працює одночасно з новою, доки Render не зупинить стару):
 *  - стара версія захоплює й рядки видів, яких не знає (picking_card, problem_alert, daily_ops_report): її прохід падає
 *    на такій групі, а рядки лишаються pending під орендою до 5 хв — нова версія забирає їх після оренди (не губляться й
 *    не позначаються failed); рядки старої оренди нова версія так само бере лише після її завершення;
 *  - «Нове замовлення» працівнику, якому вже надходять картки: стара версія це правило не знає. Нова версія, ставлячи в
 *    чергу картку, замінює ще не захоплені рядки «Нове замовлення» того самого замовлення для тієї самої прив'язки
 *    (skipped «superseded») і ставить «надгробок» із тим самим ключем дедуплікації — стара версія вже не може поставити
 *    такий рядок (ON CONFLICT DO NOTHING); такий рядок, захоплений новою версією, — skipped «superseded».
 *  Залишковий одноразовий ризик (лише в це вікно): рядок «Нове замовлення», який стара версія вже захопила, вона
 *  надішле; стара версія не знає inflight_at — якщо нова впаде посеред запиту, а рядок після оренди візьме стара, він
 *  може прийти вдруге без позначки; 429 у старій версії перезаписує хід рядка кодом «rate_limited» — фото такої картки
 *  можуть прийти вдруге. Пакет W (оренда обробника черги з пільговим стартом) скорочує саме вікно перекриття.
 */
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { runtimeErrorLogFields, type DbOrTx } from "~/db/client.server";
import { messengerLinks, messengerOutbox } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { makeT } from "~/i18n";
import { logger } from "~/lib/logger.server";
import { resolveStoredActor } from "~/modules/bulk-operations/actor.server";
import type { AppMode } from "~/server/types";
import { actorIsActive } from "../access.server";
import { MESSENGER_LIMITS, OUTBOX_KINDS, SIMULATOR_ADDRESS_PREFIX, type MessengerOutcome, type OutboxKind } from "../constants";
import { RESULT_CODE_RE } from "../errors.server";
import { addressSha256, writeJournal } from "../journal.server";
import { markLinkBlocked, toLinkView, type LinkBlockCode, type LinkRow } from "../links.server";
import { loadBotPolicy, policyAllowsActor } from "../policy.server";
import { esc } from "../render";
import type { BotPolicy, MessengerTransport, OutAction } from "../types";
import { parsePayload, type OutboxPayloads } from "./payloads";
import { GROUPABLE_KINDS, renderNotification, type RenderedNotification } from "./render";
import { isQuietHours } from "./time";
import { canReceiveKind, isNotificationType, newOrderReplacedByPicking, NOTIFICATION_RULES, typeEnabledFor } from "./types";

export type OutboxRow = typeof messengerOutbox.$inferSelect;

/** Темп і межі відправника (T128: ≈ 1 повідомлення / с на чат; масово — ≈ 30 / с). */
export const OUTBOX_PACING = {
  /** Пауза між будь-якими двома запитами (Telegram). */
  minGapMs: 50,
  /** Пауза після кожного повідомлення в один чат (альбом із N фото — N повідомлень). */
  perChatGapMs: 1000,
  /** Оренда захоплених рядків (інший відправник їх не бере; після збою процесу — знову готові). */
  leaseMs: 5 * 60 * 1000,
  /** Бюджет одного проходу (обробник черги послідовний — довгий прохід блокує інші завдання). */
  passBudgetMs: 20_000,
} as const;

/**
 * Найбільше рядків, які прохід добирає до пар (прив'язка, вид-перелік), уже захоплених першим запитом (D7): обмежує
 * записи журналу й оновлення одного проходу (бюджет 20 с), решта пачки — наступним проходом.
 */
export const OUTBOX_GROUP_EXTRA_MAX = 500;

/** Види, текст яких після НЕВІДОМОГО результату надсилається ще раз (один) із позначкою «🔁 Повторно» — див. опис модуля. */
export const OUTBOX_CRITICAL_KINDS: ReadonlySet<OutboxKind> = new Set<OutboxKind>(["picking_card", "problem_alert", "action_result"]);

/** Альбом — від 2 до 10 фото (T84); одне фото — окремим повідомленням. */
const ALBUM_MIN = 2;
const ALBUM_MAX = 10;

const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 30 * 60 * 1000;

/** Пауза перед повтором після n-ї невдалої спроби: 30 с · 2^(n−1), не довше 30 хв. */
export function outboxBackoffMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
}

export interface SenderDeps {
  db: DbOrTx;
  mode: AppMode;
  ownerIds: ReadonlySet<string>;
  /** Транспорт для адреси чату (симулятор / Telegram) або null — доставити неможливо. */
  transportFor: (address: string) => MessengerTransport | null;
  /**
   * Чи підключено канал адреси зараз (Telegram — бот підключений на сторінці «Telegram»; симулятор — завжди). false →
   * рядки skipped «bot_disconnected», транспорт не викликається. Типово — так.
   */
  connected?: (address: string) => boolean | Promise<boolean>;
  /** Чи дотримуватися темпу для адреси (Telegram — так; симулятор демо — ні). Типово — для всіх, крім "sim-…". */
  paced?: (address: string) => boolean;
  /** Час для записів у базі (типово new Date()). */
  now?: () => Date;
  /** Монотонний годинник темпу, мс (тести підставляють керований разом зі sleep). */
  clockMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  batch?: number;
  passBudgetMs?: number;
  /** Межа добору рядків пар-переліків (типово OUTBOX_GROUP_EXTRA_MAX; 0 — без добору). */
  groupExtraMax?: number;
}

export interface SendResult {
  /** Захоплено рядків. */
  claimed: number;
  sent: number;
  failed: number;
  skipped: number;
  /** Перенесено (429, помилка з повтором, бюджет проходу). */
  deferred: number;
  /** Надіслано повідомлень (кілька подій одного виду — одне повідомлення). */
  messages: number;
  /** Рядків pending після проходу (для ланцюжка messenger.outbox). */
  pending: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------------------------
// Класифікація помилок
// ---------------------------------------------------------------------------------------------------------------

/**
 * Доля запиту після помилки:
 * - rate_limited — 429 з retry_after (не надіслано; чекати);
 * - blocked — чат недоступний назавжди (прив'язка позначається blocked_at);
 * - rejected — інша відмова Telegram 4xx (не надіслано; повтор не допоможе);
 * - not_sent — запит точно не дійшов до Telegram (з'єднання не встановлено, помилка поза Telegram) — повтор безпечний;
 * - uncertain — запит міг бути надісланий і виконаний (тайм-аут, обрив, 5xx, відповідь без очікуваного вмісту).
 */
export type SendFate = "rate_limited" | "blocked" | "rejected" | "not_sent" | "uncertain";

export interface SendErrorClass {
  code: string;
  /** 429: через скільки мс повторити (не витрачає спробу). */
  retryAfterMs: number | null;
  /** Відмова, яку повтор не виправить (Telegram 4xx, крім 429). */
  permanent: boolean;
  fate: SendFate;
  /** blocked — код для messenger_links.blocked_code. */
  blockCode?: LinkBlockCode;
}

/**
 * Коди мережевих помилок (undici / Node) етапу З'ЄДНАННЯ: запит до Telegram не надсилався — повтор безпечний. Інші
 * (обрив ECONNRESET / UND_ERR_SOCKET, тайм-аут відповіді) — результат невідомий.
 */
const CONNECT_PHASE_CODE_RE =
  /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EHOSTDOWN|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT|CERT_[A-Z_]+|UNABLE_TO_[A-Z_]+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_ALTNAME_INVALID)$/;

/**
 * Помилка транспорту → код (без тексту), доля запиту, retry_after (качина типізація TelegramApiError: code, retryAfter,
 * description — текст Telegram або «Назва/КОД» мережевої помилки).
 */
export function classifySendError(e: unknown): SendErrorClass {
  const err = (e ?? {}) as { code?: unknown; retryAfter?: unknown; description?: unknown };
  const code = typeof err.code === "string" && RESULT_CODE_RE.test(err.code) ? err.code : "error";
  if (typeof err.retryAfter === "number" && Number.isFinite(err.retryAfter) && err.retryAfter >= 0) {
    return { code: "rate_limited", retryAfterMs: Math.ceil(err.retryAfter * 1000), permanent: false, fate: "rate_limited" };
  }
  const description = typeof err.description === "string" ? err.description : "";
  const blocked = (blockCode: LinkBlockCode): SendErrorClass => ({ code: blockCode, retryAfterMs: null, permanent: true, fate: "blocked", blockCode });
  // 403 особистого чату — бот не може писати цьому користувачу (заблоковано, деактивовано, не починав розмову).
  if (code === "api_403") {
    if (/blocked by the user/i.test(description)) return blocked("bot_blocked");
    if (/deactivated/i.test(description)) return blocked("user_deactivated");
    return blocked("chat_forbidden");
  }
  if (code === "api_400" && /chat not found/i.test(description)) return blocked("chat_not_found");
  if (/^api_4\d\d$/.test(code) && code !== "api_429") return { code, retryAfterMs: null, permanent: true, fate: "rejected" };
  if (code === "timeout" || code === "invalid_response" || /^(?:api|http)_5\d\d$/.test(code)) {
    return { code, retryAfterMs: null, permanent: false, fate: "uncertain" };
  }
  if (code === "network") {
    const cause = description.includes("/") ? description.slice(description.lastIndexOf("/") + 1) : "";
    return { code, retryAfterMs: null, permanent: false, fate: CONNECT_PHASE_CODE_RE.test(cause) ? "not_sent" : "uncertain" };
  }
  // Інше (http_4xx без відповіді Bot API, недійсний токен — запит не надсилався, помилка поза Telegram) — не надіслано.
  return { code, retryAfterMs: null, permanent: false, fate: "not_sent" };
}

// ---------------------------------------------------------------------------------------------------------------
// Хід рядка (error_code)
// ---------------------------------------------------------------------------------------------------------------

/** Хід надсилання рядка: зберігається в error_code, поки рядок pending (див. опис модуля, п. 7). */
export interface OutboxProgress {
  /** Скільки фото вже оброблено (надіслано, пропущено або вважаються доставленими). */
  photos: number;
  /** Альбом не прийнято — фото по одному. */
  single: boolean;
  /** Наступний текст — повтор після невідомого результату (з позначкою «🔁 Повторно»). */
  resend: boolean;
  /** Код останньої помилки (довідково) або null. */
  code: string | null;
}

const NO_PROGRESS: OutboxProgress = { photos: 0, single: false, resend: false, code: null };
const PHOTOS_PROGRESS_RE = /^photos\.(\d{1,2})((?:\.(?:single|resend))*)(?:\.([a-z][A-Za-z0-9_]*))?$/;
const RESEND_PROGRESS_RE = /^resend(?:\.([a-z][A-Za-z0-9_]*))?$/;

/** error_code рядка → хід («photos.<n>[.<код>]» попередньої версії теж розпізнається). */
export function parseProgress(errorCode: string | null | undefined): OutboxProgress {
  const value = errorCode ?? "";
  const photos = PHOTOS_PROGRESS_RE.exec(value);
  if (photos) {
    const flags = photos[2] ?? "";
    return { photos: Number(photos[1]), single: flags.includes(".single"), resend: flags.includes(".resend"), code: photos[3] ?? null };
  }
  const resend = RESEND_PROGRESS_RE.exec(value);
  if (resend) return { ...NO_PROGRESS, resend: true, code: resend[1] ?? null };
  return { ...NO_PROGRESS, code: value && RESULT_CODE_RE.test(value) ? value : null };
}

/** Хід → error_code (null — ходу немає). */
export function progressCode(p: OutboxProgress): string | null {
  const code = p.code && /^[a-z][A-Za-z0-9_]{0,40}$/.test(p.code) ? p.code : null;
  if (p.photos > 0 || p.single) {
    const base = `photos.${Math.max(0, Math.min(99, Math.trunc(p.photos)))}${p.single ? ".single" : ""}${p.resend ? ".resend" : ""}`;
    return code ? `${base}.${code}` : base;
  }
  if (p.resend) return code ? `resend.${code}` : "resend";
  return code;
}

// ---------------------------------------------------------------------------------------------------------------
// Захоплення й групи
// ---------------------------------------------------------------------------------------------------------------

/** id рядків результату `update … returning id` (PGlite / node-postgres). */
function returnedIds(result: unknown): string[] {
  const r = result as { rows?: Array<{ id: string }> } | Array<{ id: string }>;
  return (Array.isArray(r) ? r : (r.rows ?? [])).map((x) => String(x.id));
}

/** Види, відомі цій версії (рядки невідомих видів — новішої версії — не захоплюються). */
const KNOWN_KINDS_SQL = sql.join(
  OUTBOX_KINDS.map((k) => sql`${k}`),
  sql`, `,
);

/** Захоплення готових рядків з орендою (паралельний відправник їх не візьме). */
async function claimRows(db: DbOrTx, now: Date, batch: number): Promise<OutboxRow[]> {
  const leaseUntil = new Date(now.getTime() + OUTBOX_PACING.leaseMs);
  const result = await db.execute(sql`
    update ${messengerOutbox} set next_attempt_at = ${leaseUntil.toISOString()}::timestamptz
    where id in (
      select id from ${messengerOutbox}
      where status = 'pending' and next_attempt_at <= ${now.toISOString()}::timestamptz and kind in (${KNOWN_KINDS_SQL})
      order by next_attempt_at, created_at
      limit ${batch}
      for update skip locked
    )
    returning id`);
  const ids = returnedIds(result);
  if (ids.length === 0) return [];
  return db.select().from(messengerOutbox).where(inArray(messengerOutbox.id, ids)).orderBy(asc(messengerOutbox.createdAt), asc(messengerOutbox.id));
}

/**
 * Добір (D7): для кожної пари (прив'язка, вид-перелік) серед захоплених — решта ГОТОВИХ рядків цієї пари (не більше maxExtra
 * за прохід загалом), з тим самим FOR UPDATE SKIP LOCKED і орендою, що claimRows: рядки, взяті іншим відправником, або
 * вже захоплені (оренда — next_attempt_at у майбутньому) сюди не потрапляють; відкладені (429, повтор) — теж.
 */
async function claimGroupRest(db: DbOrTx, claimed: readonly OutboxRow[], now: Date, maxExtra: number): Promise<OutboxRow[]> {
  let left = Math.max(0, Math.floor(maxExtra));
  if (left === 0) return [];
  const leaseUntil = new Date(now.getTime() + OUTBOX_PACING.leaseMs);
  const pairs = new Map<string, { linkId: string; kind: OutboxKind }>();
  for (const r of claimed) if (GROUPABLE_KINDS.has(r.kind)) pairs.set(`${r.linkId}|${r.kind}`, { linkId: r.linkId, kind: r.kind });
  const ids: string[] = [];
  for (const { linkId, kind } of pairs.values()) {
    if (left <= 0) break;
    const result = await db.execute(sql`
      update ${messengerOutbox} set next_attempt_at = ${leaseUntil.toISOString()}::timestamptz
      where id in (
        select id from ${messengerOutbox}
        where status = 'pending' and next_attempt_at <= ${now.toISOString()}::timestamptz
          and link_id = ${linkId}::uuid and kind = ${kind}
        order by next_attempt_at, created_at
        limit ${left}
        for update skip locked
      )
      returning id`);
    const got = returnedIds(result);
    ids.push(...got);
    left -= got.length;
  }
  if (ids.length === 0) return [];
  return db.select().from(messengerOutbox).where(inArray(messengerOutbox.id, ids));
}

interface Group {
  linkId: string;
  kind: OutboxKind;
  rows: OutboxRow[];
}

/** Рядки одного виду однієї прив'язки — одна група (для видів поза GROUPABLE_KINDS — кожен окремо). */
export function groupRows(rows: readonly OutboxRow[]): Group[] {
  const groups: Group[] = [];
  const index = new Map<string, Group>();
  for (const row of rows) {
    if (!GROUPABLE_KINDS.has(row.kind)) {
      groups.push({ linkId: row.linkId, kind: row.kind, rows: [row] });
      continue;
    }
    const key = `${row.linkId}|${row.kind}`;
    const g = index.get(key);
    if (g) g.rows.push(row);
    else {
      const created: Group = { linkId: row.linkId, kind: row.kind, rows: [row] };
      index.set(key, created);
      groups.push(created);
    }
  }
  return groups;
}

/** Причина пропуску групи або null (можна надсилати). */
function skipReason(kind: OutboxKind, link: LinkRow | undefined, actor: Actor | null, policy: BotPolicy, now: Date): string | null {
  if (!link || link.status !== "active") return "link_inactive";
  if (link.blockedAt) return "chat_blocked";
  if (!policy.enabled) return "bot_disabled";
  if (!actorIsActive(actor)) return "actor_inactive";
  if (!policyAllowsActor(policy, actor)) return "staff_not_allowed";
  if (!canReceiveKind(actor, kind)) return "forbidden";
  if (isNotificationType(kind)) {
    const prefs = toLinkView(link, now).prefs;
    if (!typeEnabledFor(prefs, actor, kind)) return kind === "new_order" && newOrderReplacedByPicking(prefs, actor) ? "superseded" : "disabled";
  }
  return null;
}

/** Вид із сумами (правило типу amounts — лише типи власника): повідомлення з protect (огляд B3). */
export function withAmounts(kind: OutboxKind): boolean {
  return isNotificationType(kind) && NOTIFICATION_RULES[kind].amounts;
}

// ---------------------------------------------------------------------------------------------------------------
// Стан рядків
// ---------------------------------------------------------------------------------------------------------------

/** Рядок і його хід (змінюється кроками; записується в error_code). */
interface Tracked {
  row: OutboxRow;
  progress: OutboxProgress;
}

/** Рядок у роботі: розібраний payload і хід. */
interface Member extends Tracked {
  payload: OutboxPayloads[OutboxKind];
}

type Finish =
  | { status: "sent" }
  | { status: "skipped"; code: string }
  | { status: "failed"; code: string }
  /** Повтор із паузою (спроба витрачається); code — код помилки (хід рядка зберігається). */
  | { status: "retry"; code: string }
  /** 429: без витрати спроби (хід зберігається). */
  | { status: "rate_limited"; until: Date }
  /** Бюджет проходу: знову готовий зараз (хід зберігається). */
  | { status: "released" };

type FinalState = "sent" | "skipped" | "failed" | "deferred";

const OUTCOME: Readonly<Record<Exclude<FinalState, "deferred">, MessengerOutcome>> = { sent: "ok", skipped: "ignored", failed: "error" };

const safeCode = (code: string) => (RESULT_CODE_RE.test(code) ? code : "error");

/** Записує однаковий набір полів рядкам, згрупованим за значенням error_code (CAS status = 'pending'). */
async function updateByCode(
  db: DbOrTx,
  members: readonly Tracked[],
  codeOf: (m: Tracked) => string | null,
  set: Omit<PgUpdateSetSource<typeof messengerOutbox>, "errorCode">,
): Promise<string[]> {
  const byCode = new Map<string | null, string[]>();
  for (const m of members) {
    const c = codeOf(m);
    const list = byCode.get(c);
    if (list) list.push(m.row.id);
    else byCode.set(c, [m.row.id]);
  }
  const updated: string[] = [];
  for (const [code, ids] of byCode) {
    const rows = await db
      .update(messengerOutbox)
      .set({ ...set, errorCode: code })
      .where(and(inArray(messengerOutbox.id, ids), eq(messengerOutbox.status, "pending")))
      .returning({ id: messengerOutbox.id });
    updated.push(...rows.map((r) => r.id));
  }
  return updated;
}

/** Хід із кодом помилки (для відкладених рядків). */
const withCode = (p: OutboxProgress, code: string | null): OutboxProgress => ({ ...p, code });

/** Стан рядків після спроби (CAS status = 'pending'; inflight_at очищається); повертає кінцевий стан кожного рядка. */
async function applyFinish(db: DbOrTx, members: readonly Tracked[], f: Finish, now: Date): Promise<Array<{ row: OutboxRow; state: FinalState }>> {
  if (members.length === 0) return [];
  const all = (state: FinalState) => members.map((m) => ({ row: m.row, state }));
  switch (f.status) {
    case "sent":
      await updateByCode(db, members, () => null, { status: "sent", sentAt: now, attempts: sql`${messengerOutbox.attempts} + 1`, inflightAt: null });
      return all("sent");
    case "skipped":
      await updateByCode(db, members, () => safeCode(f.code), { status: "skipped", inflightAt: null });
      return all("skipped");
    case "failed":
      await updateByCode(db, members, () => safeCode(f.code), { status: "failed", attempts: sql`${messengerOutbox.attempts} + 1`, inflightAt: null });
      return all("failed");
    case "rate_limited":
      // 429 — не невдача рядка: спроба не витрачається, хід зберігається.
      await updateByCode(db, members, (m) => progressCode(withCode(m.progress, "rate_limited")), { nextAttemptAt: f.until, inflightAt: null });
      return all("deferred");
    case "released":
      await updateByCode(db, members, (m) => progressCode(withCode(m.progress, null)), { nextAttemptAt: now, inflightAt: null });
      return all("deferred");
    case "retry": {
      // Спроби кожного рядка рахуються окремо (у групі можуть бути рядки з різною кількістю спроб).
      const out: Array<{ row: OutboxRow; state: FinalState }> = [];
      for (const m of members) {
        const attempts = m.row.attempts + 1;
        const exhausted = attempts >= MESSENGER_LIMITS.outboxMaxAttempts;
        await db
          .update(messengerOutbox)
          .set(
            exhausted
              ? { status: "failed", attempts, errorCode: safeCode(f.code), inflightAt: null }
              : {
                  attempts,
                  errorCode: progressCode(withCode(m.progress, safeCode(f.code))),
                  nextAttemptAt: new Date(now.getTime() + outboxBackoffMs(attempts)),
                  inflightAt: null,
                },
          )
          .where(and(eq(messengerOutbox.id, m.row.id), eq(messengerOutbox.status, "pending")));
        out.push({ row: m.row, state: exhausted ? "failed" : "deferred" });
      }
      return out;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Прохід
// ---------------------------------------------------------------------------------------------------------------

/** Підготовлене повідомлення групи (після перевірок і розбору payload) — черга кроків одного чату. */
interface Job {
  kind: OutboxKind;
  link: LinkRow;
  actor: Actor | null;
  transport: MessengerTransport;
  paced: boolean;
  members: Member[];
  rendered: RenderedNotification;
  /** Фото (лише група з одного рядка — картка комплектації); ≤ ALBUM_MAX. */
  photos: Array<{ url: string; caption: string }>;
}

type Step = { kind: "album" } | { kind: "photo"; index: number } | { kind: "text" };

/** Наступний крок: альбом (ще жодного фото, ≥ 2, альбом не відхилено) → фото по одному → текст. */
function nextStep(job: Job): Step {
  const total = job.photos.length;
  const p = job.members.length === 1 ? job.members[0]!.progress : null;
  const done = p ? Math.min(p.photos, total) : total;
  if (p && done < total) return !p.single && done === 0 && total >= ALBUM_MIN ? { kind: "album" } : { kind: "photo", index: done };
  return { kind: "text" };
}

/** Результат кроку для планувальника. */
interface StepOutcome {
  /** Чи був запит до каналу (темп). */
  requested: boolean;
  /** Скільки повідомлень у чаті створив запит (альбом — кількість фото). */
  messages: number;
  /** Повідомлення групи завершено (надіслано / відкладено / відмова) — далі наступне в цьому чаті. */
  done: boolean;
  /** 429: решта повідомлень цього чату — до цього моменту. */
  holdUntil?: Date;
  /** Чат недоступний: решта повідомлень цього чату — skipped «chat_blocked». */
  blocked?: boolean;
}

export async function sendOutboxBatch(deps: SenderDeps): Promise<SendResult> {
  const db = deps.db;
  const nowFn = deps.now ?? (() => new Date());
  const clockMs = deps.clockMs ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const paced = deps.paced ?? ((address: string) => !address.startsWith(SIMULATOR_ADDRESS_PREFIX));
  const budget = deps.passBudgetMs ?? OUTBOX_PACING.passBudgetMs;
  const result: SendResult = { claimed: 0, sent: 0, failed: 0, skipped: 0, deferred: 0, messages: 0, pending: 0 };

  const claimNow = nowFn();
  const first = await claimRows(db, claimNow, Math.max(1, Math.min(deps.batch ?? MESSENGER_LIMITS.outboxBatch, MESSENGER_LIMITS.outboxBatch)));
  const extra = first.length > 0 ? await claimGroupRest(db, first, claimNow, deps.groupExtraMax ?? OUTBOX_GROUP_EXTRA_MAX) : [];
  // Хронологічний порядок (перелік у повідомленні — за моментом постановки в чергу).
  const rows = [...first, ...extra].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  result.claimed = rows.length;

  if (rows.length > 0) {
    const policy = await loadBotPolicy(db);
    const linkIds = [...new Set(rows.map((r) => r.linkId))];
    const links = new Map((await db.select().from(messengerLinks).where(inArray(messengerLinks.id, linkIds))).map((l) => [l.id, l]));
    const actors = new Map<string, Actor | null>();
    for (const link of links.values()) {
      if (!actors.has(link.actorId)) actors.set(link.actorId, await resolveStoredActor(db, link.actorId, { mode: deps.mode, ownerIds: deps.ownerIds }));
    }
    const labels = await linkEventLabels(db, rows);

    /** Записати стан рядків, лічильники й журнал (лише кінцеві стани: sent / skipped / failed). */
    const settle = async (list: readonly Tracked[], f: Finish, link: LinkRow | undefined, actor: Actor | null, transportMs = 0) => {
      const finals = await applyFinish(db, list, f, nowFn());
      for (const { row, state } of finals) {
        result[state] += 1;
        if (state !== "deferred") await journalRow(db, row, link, actor, OUTCOME[state], transportMs, nowFn());
      }
    };
    const tracked = (list: readonly OutboxRow[]): Tracked[] => list.map((row) => ({ row, progress: parseProgress(row.errorCode) }));

    const render = (kind: OutboxKind, link: LinkRow, list: readonly Member[]): RenderedNotification =>
      renderNotification(
        kind,
        list.map((m) => m.payload),
        { locale: link.locale === "en" ? "en" : "uk", now: nowFn(), linkLabels: labels },
      );

    // 1. Перевірки й підготовка кожної групи (без запитів до каналу).
    const jobs: Job[] = [];
    for (const group of groupRows(rows)) {
      const link = links.get(group.linkId);
      const actor = link ? (actors.get(link.actorId) ?? null) : null;
      const reason = skipReason(group.kind, link, actor, policy, nowFn());
      if (reason !== null || !link) {
        await settle(tracked(group.rows), { status: "skipped", code: reason ?? "link_inactive" }, link, actor);
        continue;
      }
      if (deps.connected && !(await deps.connected(link.address))) {
        await settle(tracked(group.rows), { status: "skipped", code: "bot_disconnected" }, link, actor);
        continue;
      }
      const transport = deps.transportFor(link.address);
      if (!transport || transport.channel !== link.channel) {
        await settle(tracked(group.rows), { status: "failed", code: "transport_unavailable" }, link, actor);
        continue;
      }

      // Недійсний payload (стара версія / помилка коду) — лише цей рядок failed; решта групи надсилається.
      const valid: Member[] = [];
      const invalid: OutboxRow[] = [];
      for (const row of group.rows) {
        const payload = parsePayload(row.kind, row.payload);
        if (payload) valid.push({ row, payload, progress: parseProgress(row.errorCode) });
        else invalid.push(row);
      }
      if (invalid.length > 0) await settle(tracked(invalid), { status: "failed", code: "invalid_payload" }, link, actor);
      if (valid.length === 0) continue;

      let rendered: RenderedNotification;
      try {
        rendered = render(group.kind, link, valid);
      } catch (e) {
        logger.warn("messenger.notify_render_failed", { kind: group.kind, ...runtimeErrorLogFields(e) });
        await settle(valid, { status: "failed", code: "render_failed" }, link, actor);
        continue;
      }
      const photos = valid.length === 1 ? (rendered.photos ?? []).slice(0, ALBUM_MAX) : [];

      // Невизначене надсилання попередньої спроби (inflight_at — процес упав посеред запиту, п. 9 опису).
      const keep: Member[] = [];
      for (const m of valid) {
        if (!m.row.inflightAt) {
          keep.push(m);
          continue;
        }
        const total = photos.length;
        if (total > 0 && m.progress.photos < total) {
          // У польоті було фото: альбом / це фото вважаються доставленими (фото не повторюються).
          const album = !m.progress.single && m.progress.photos === 0 && total >= ALBUM_MIN;
          m.progress = { ...m.progress, photos: album ? total : m.progress.photos + 1, code: null };
          logger.warn("messenger.notify_inflight_recovered", { kind: group.kind, stage: album ? "album" : "photo", action: "continue" });
          keep.push(m);
          continue;
        }
        if (OUTBOX_CRITICAL_KINDS.has(group.kind) && !m.progress.resend) {
          m.progress = { ...m.progress, resend: true, code: null };
          logger.warn("messenger.notify_inflight_recovered", { kind: group.kind, stage: "text", action: "resend" });
          keep.push(m);
          continue;
        }
        logger.warn("messenger.notify_inflight_recovered", { kind: group.kind, stage: "text", action: "skip" });
        await settle([m], { status: "skipped", code: "uncertain" }, link, actor);
      }
      if (keep.length === 0) continue;
      if (keep.length !== valid.length) {
        try {
          rendered = render(group.kind, link, keep);
        } catch (e) {
          logger.warn("messenger.notify_render_failed", { kind: group.kind, ...runtimeErrorLogFields(e) });
          await settle(keep, { status: "failed", code: "render_failed" }, link, actor);
          continue;
        }
      }
      jobs.push({ kind: group.kind, link, actor, transport, paced: paced(link.address), members: keep, rendered, photos });
    }

    // 2. Надсилання: планувальник по чатах (темп T128, бюджет проходу).
    const step = async (job: Job): Promise<StepOutcome> => {
      const { link, actor, kind } = job;
      const current = nextStep(job);
      // Перед запитом: inflight_at і хід ДО кроку (CAS pending — рядок, уже не pending, з повідомлення вибуває).
      const marked = new Set(
        await updateByCode(db, job.members, (m) => progressCode(withCode(m.progress, null)), { inflightAt: nowFn() }),
      );
      if (marked.size !== job.members.length) {
        job.members = job.members.filter((m) => marked.has(m.row.id));
        if (job.members.length === 0) return { requested: false, messages: 0, done: true };
        if (current.kind === "text") {
          try {
            job.rendered = render(kind, link, job.members);
          } catch (e) {
            logger.warn("messenger.notify_render_failed", { kind, ...runtimeErrorLogFields(e) });
            await settle(job.members, { status: "failed", code: "render_failed" }, link, actor);
            return { requested: false, messages: 0, done: true };
          }
        }
      }
      const total = job.photos.length;
      const saveProgress = () => updateByCode(db, job.members, (m) => progressCode(withCode(m.progress, null)), { inflightAt: null });
      const startedMs = clockMs();
      let action: OutAction;
      if (current.kind === "album") {
        action = { kind: "album", photos: job.photos, silent: true, fallback: "none", ...(withAmounts(kind) ? { protect: true } : {}) };
      } else if (current.kind === "photo") {
        const photo = job.photos[current.index]!;
        action = { kind: "photo", url: photo.url, caption: photo.caption, silent: true, ...(withAmounts(kind) ? { protect: true } : {}) };
      } else {
        const resend = job.members.some((m) => m.progress.resend);
        const marker = resend ? `${esc(makeT(link.locale === "en" ? "en" : "uk")("bot.notify.msg.resent"))}\n\n` : "";
        action = {
          kind: "message",
          html: `${marker}${job.rendered.html}`,
          ...(job.rendered.buttons?.length ? { buttons: job.rendered.buttons } : {}),
          ...(withAmounts(kind) ? { protect: true } : {}),
          ...(isQuietHours(nowFn()) ? { silent: true } : {}),
        };
      }
      const photoDone = (count: number) => {
        const p = job.members[0]!.progress;
        job.members[0]!.progress = { ...p, photos: Math.min(total, count), code: null };
      };
      try {
        await job.transport.deliver(link.address, [action]);
        if (current.kind === "album") {
          photoDone(total);
          await saveProgress();
          return { requested: true, messages: total, done: false };
        }
        if (current.kind === "photo") {
          photoDone(current.index + 1);
          await saveProgress();
          return { requested: true, messages: 1, done: false };
        }
        result.messages += 1;
        await settle(job.members, { status: "sent" }, link, actor, clockMs() - startedMs);
        return { requested: true, messages: 1, done: true };
      } catch (e) {
        const c = classifySendError(e);
        const transportMs = clockMs() - startedMs;
        logger.warn("messenger.notify_send_failed", { kind, step: current.kind, code: c.code, fate: c.fate, retryAfterMs: c.retryAfterMs });
        switch (c.fate) {
          case "rate_limited": {
            const until = new Date(nowFn().getTime() + (c.retryAfterMs ?? 0));
            await settle(job.members, { status: "rate_limited", until }, link, actor);
            return { requested: true, messages: 1, done: true, holdUntil: until };
          }
          case "blocked":
            // Чат недоступний назавжди: прив'язка позначається, рядок — failed, решта рядків чату — без запитів.
            if (await markLinkBlocked(db, link.id, c.blockCode ?? "chat_forbidden", nowFn())) {
              logger.warn("messenger.notify_chat_blocked", { kind, code: c.code });
            }
            await settle(job.members, { status: "failed", code: c.code }, link, actor, transportMs);
            return { requested: true, messages: 1, done: true, blocked: true };
          case "rejected":
            if (current.kind === "album" && c.code === "api_400") {
              // Альбом не прийнято — далі фото по одному (із запасним завантаженням у транспорті).
              const p = job.members[0]!.progress;
              job.members[0]!.progress = { ...p, single: true, code: null };
              await saveProgress();
              return { requested: true, messages: 1, done: false };
            }
            if (current.kind === "photo" && c.code === "api_400") {
              // Фото не прийнято (адреса, формат): лише вид і код — без адреси фото; далі наступне фото й текст.
              logger.warn("messenger.notify_photo_failed", { kind, code: c.code });
              photoDone(current.index + 1);
              await saveProgress();
              return { requested: true, messages: 1, done: false };
            }
            await settle(job.members, { status: "failed", code: c.code }, link, actor, transportMs);
            return { requested: true, messages: 1, done: true };
          case "not_sent":
            // Повтор безпечний: фото, уже оброблені, наступна спроба не повторює (хід зберігається).
            await settle(job.members, { status: "retry", code: c.code }, link, actor, transportMs);
            return { requested: true, messages: 1, done: true };
          case "uncertain": {
            if (current.kind !== "text") {
              // Фото / альбом могли дійти — вважаються доставленими (фото не повторюються).
              photoDone(current.kind === "album" ? total : current.index + 1);
              await saveProgress();
              return { requested: true, messages: current.kind === "album" ? total : 1, done: false };
            }
            const again = job.members.filter((m) => OUTBOX_CRITICAL_KINDS.has(kind) && !m.progress.resend);
            const skip = job.members.filter((m) => !again.includes(m));
            for (const m of again) m.progress = { ...m.progress, resend: true };
            logger.warn("messenger.notify_uncertain", { kind, code: c.code, resend: again.length, skipped: skip.length });
            if (again.length > 0) await settle(again, { status: "retry", code: c.code }, link, actor, transportMs);
            if (skip.length > 0) await settle(skip, { status: "skipped", code: "uncertain" }, link, actor, transportMs);
            return { requested: true, messages: 1, done: true };
          }
        }
      }
    };

    const queues = new Map<string, Job[]>();
    for (const job of jobs) {
      const q = queues.get(job.link.address);
      if (q) q.push(job);
      else queues.set(job.link.address, [job]);
    }
    const chatReadyAt = new Map<string, number>();
    let nextAnyAt = Number.NEGATIVE_INFINITY;
    const startedMs = clockMs();
    while (queues.size > 0) {
      // Чат, чий наступний крок можна зробити найраніше (за рівності — у порядку черги).
      let pick: { address: string; readyAt: number } | null = null;
      for (const [address, q] of queues) {
        const readyAt = q[0]!.paced ? Math.max(nextAnyAt, chatReadyAt.get(address) ?? Number.NEGATIVE_INFINITY) : Number.NEGATIVE_INFINITY;
        if (!pick || readyAt < pick.readyAt) pick = { address, readyAt };
      }
      const address = pick!.address;
      const queue = queues.get(address)!;
      const job = queue[0]!;
      if (job.paced) {
        const nowMs = clockMs();
        const wait = Math.max(0, pick!.readyAt - nowMs);
        if (nowMs + wait - startedMs > budget) {
          // Бюджет проходу вичерпано: усе, що лишилося, — наступним проходом (хід зберігається).
          for (const q of queues.values()) for (const j of q) await settle(j.members, { status: "released" }, j.link, j.actor);
          break;
        }
        if (wait > 0) await sleep(wait);
      }
      const outcome = await step(job);
      if (job.paced && outcome.requested) {
        const doneMs = clockMs();
        nextAnyAt = doneMs + OUTBOX_PACING.minGapMs;
        chatReadyAt.set(address, doneMs + OUTBOX_PACING.perChatGapMs * Math.max(1, outcome.messages));
      }
      if (!outcome.done) continue;
      queue.shift();
      if (outcome.holdUntil || outcome.blocked) {
        // 429 — решта цього чату чекає retry_after (хід зберігається); недоступний чат — решта без запитів.
        for (const j of queue) {
          await settle(j.members, outcome.holdUntil ? { status: "rate_limited", until: outcome.holdUntil } : { status: "skipped", code: "chat_blocked" }, j.link, j.actor);
        }
        queue.length = 0;
      }
      if (queue.length === 0) queues.delete(address);
    }
  }

  const [row] = await db.select({ n: count() }).from(messengerOutbox).where(eq(messengerOutbox.status, "pending"));
  result.pending = Number(row?.n ?? 0);
  return result;
}

/** Мітки прив'язок працівників для link_event (лише збережена мітка «@username» / ім'я; без id чату). */
async function linkEventLabels(db: DbOrTx, rows: readonly OutboxRow[]): Promise<Map<string, string | null>> {
  const ids = rows
    .filter((r) => r.kind === "link_event")
    .map((r) => parsePayload("link_event", r.payload)?.linkId)
    .filter((id): id is string => typeof id === "string");
  if (ids.length === 0) return new Map();
  const found = await db.select({ id: messengerLinks.id, label: messengerLinks.label }).from(messengerLinks).where(inArray(messengerLinks.id, [...new Set(ids)]));
  return new Map(found.map((l) => [l.id, l.label]));
}

/** Рядок журналу бота kind "notification" (без тексту; адреса — SHA-256; ціль — рядок черги). */
async function journalRow(
  db: DbOrTx,
  row: OutboxRow,
  link: LinkRow | undefined,
  actor: Actor | null,
  outcome: MessengerOutcome,
  durationMs: number,
  at: Date,
): Promise<void> {
  await writeJournal(db, {
    channel: row.channel,
    kind: "notification",
    addressSha256: link ? addressSha256(link.channel, link.address) : null,
    linkId: row.linkId,
    actor: actor ? { id: actor.id, role: actor.role } : null,
    action: `notify.${row.kind}`,
    outcome,
    targetType: "outbox",
    targetId: row.id,
    durationMs,
    at,
  });
}

