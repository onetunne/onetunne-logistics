/**
 * Етап 8 (S8-3A): відправник черги messenger_outbox (docs/stage8-design.md §2 T128 / T6, §5.5, §5.6, §10).
 *
 * Прохід:
 *  1. Захоплення ≤ MESSENGER_LIMITS.outboxBatch готових рядків (pending, next_attempt_at ≤ зараз) — FOR UPDATE SKIP LOCKED
 *     + оренда (next_attempt_at = зараз + 5 хв): паралельний відправник їх не візьме (без подвійного надсилання).
 *  2. Події одного виду для однієї прив'язки — ОДНЕ повідомлення-перелік (render.ts); щоденний звіт, результат дії й подія
 *     прив'язки — окремо. Для таких пар (прив'язка, вид-перелік) прохід ДОБИРАЄ решту їхніх готових рядків (огляд D7:
 *     пачка подій — одне повідомлення, а не по одному на кожні 25 рядків) — тим самим FOR UPDATE SKIP LOCKED з орендою, не
 *     більше OUTBOX_GROUP_EXTRA_MAX рядків за прохід.
 *  3. Перед надсиланням ЗНОВУ: прив'язка активна; бот увімкнено; актор (resolveStoredActor) активний і дозволений
 *     політикою; вид доступний актору (фінансові / критичні / link_event — лише власник); тип увімкнено; канал адреси
 *     підключено (deps.connected: бот Telegram «Відключено» на сторінці «Telegram» → «bot_disconnected», огляд E2) →
 *     інакше skipped з кодом причини (транспорт не викликається).
 *  4. Текст будується ЗАРАЗ мовою прив'язки з payload (без персональних даних); з 22:00 до 08:00 за Києвом — без звуку
 *     (тихі години — для БУДЬ-ЯКОГО виду черги); види із сумами (правило типу amounts: повернення коштів, щоденний
 *     фінансовий звіт) — із protect (заборона пересилання й збереження, огляд B3).
 *  5. Транспорт за адресою (симулятор демо / Telegram із токеном; немає — failed «transport_unavailable»). Темп для
 *     Telegram: ≥ 50 мс між повідомленнями й ≈ 1 повідомлення / с на чат (T128); бюджет проходу — 20 с (решта —
 *     наступним проходом).
 *  6. Результат: sent; 429 (retry_after, T6) → next_attempt_at = зараз + retry_after без витрати спроби, інші рядки
 *     цього чату — наступним проходом; відмова Telegram 4xx (заблоковано ботом, чат не знайдено, недійсний HTML) — failed
 *     одразу; інша помилка (мережа, 5xx, тайм-аут) — повтор через 30 с · 2^(n−1) (≤ 30 хв), після outboxMaxAttempts — failed
 *     з кодом помилки.
 *  7. Журнал бота kind "notification" на КОЖЕН надісланий / невдалий / пропущений рядок: вид, результат, прив'язка, актор,
 *     ціль outbox (uuid) — БЕЗ тексту.
 *  8. Фото (картка комплектації, RenderedNotification.photos) — ДО тексту, кожне окремим повідомленням без звуку (звук —
 *     лише в тексті, тихі години — як для інших видів), з тим самим темпом і бюджетом. Фото, яке канал не прийняв (не
 *     завантажив за адресою тощо), — попередження в журналі (вид і код, БЕЗ адреси) і далі; 429 — як для тексту (рядок
 *     відкладено, спроба не витрачається); відмова для всього чату (4xx, крім 400 і 429: 403 — бота заблоковано) — рядок
 *     failed одразу, без решти фото й тексту. Хід зберігається в error_code рядка («photos.<n>» — n фото вже оброблено): повтор
 *     після 429, бюджету чи помилки тексту не надсилає ті самі фото вдруге; надісланий рядок код очищає.
 */
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import { runtimeErrorLogFields, type DbOrTx } from "~/db/client.server";
import { messengerLinks, messengerOutbox } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { logger } from "~/lib/logger.server";
import { resolveStoredActor } from "~/modules/bulk-operations/actor.server";
import type { AppMode } from "~/server/types";
import { actorIsActive } from "../access.server";
import { MESSENGER_LIMITS, SIMULATOR_ADDRESS_PREFIX, type MessengerOutcome, type OutboxKind } from "../constants";
import { RESULT_CODE_RE } from "../errors.server";
import { addressSha256, writeJournal } from "../journal.server";
import { toLinkView, type LinkRow } from "../links.server";
import { loadBotPolicy, policyAllowsActor } from "../policy.server";
import type { BotPolicy, MessengerTransport } from "../types";
import { parsePayload, type OutboxPayloads } from "./payloads";
import { GROUPABLE_KINDS, renderNotification, type RenderedNotification } from "./render";
import { isQuietHours } from "./time";
import { canReceiveKind, isNotificationType, NOTIFICATION_RULES, typeEnabledFor } from "./types";

export type OutboxRow = typeof messengerOutbox.$inferSelect;

/** Темп і межі відправника (T128: ≈ 1 повідомлення / с на чат; масово — ≈ 30 / с). */
export const OUTBOX_PACING = {
  /** Пауза між будь-якими двома повідомленнями (Telegram). */
  minGapMs: 50,
  /** Пауза між повідомленнями в один чат (Telegram). */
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

export interface SendErrorClass {
  code: string;
  /** 429: через скільки мс повторити (не витрачає спробу). */
  retryAfterMs: number | null;
  /** Відмова, яку повтор не виправить (Telegram 4xx, крім 429). */
  permanent: boolean;
}

/** Помилка транспорту → код (без тексту), retry_after (качина типізація TelegramApiError), постійна чи ні. */
export function classifySendError(e: unknown): SendErrorClass {
  const err = (e ?? {}) as { code?: unknown; retryAfter?: unknown };
  const code = typeof err.code === "string" && RESULT_CODE_RE.test(err.code) ? err.code : "error";
  if (typeof err.retryAfter === "number" && Number.isFinite(err.retryAfter) && err.retryAfter >= 0) {
    return { code: "rate_limited", retryAfterMs: Math.ceil(err.retryAfter * 1000), permanent: false };
  }
  return { code, retryAfterMs: null, permanent: /^api_4\d\d$/.test(code) && code !== "api_429" };
}

/** id рядків результату `update … returning id` (PGlite / node-postgres). */
function returnedIds(result: unknown): string[] {
  const r = result as { rows?: Array<{ id: string }> } | Array<{ id: string }>;
  return (Array.isArray(r) ? r : (r.rows ?? [])).map((x) => String(x.id));
}

/** Захоплення готових рядків з орендою (паралельний відправник їх не візьме). */
async function claimRows(db: DbOrTx, now: Date, batch: number): Promise<OutboxRow[]> {
  const leaseUntil = new Date(now.getTime() + OUTBOX_PACING.leaseMs);
  const result = await db.execute(sql`
    update ${messengerOutbox} set next_attempt_at = ${leaseUntil.toISOString()}::timestamptz
    where id in (
      select id from ${messengerOutbox}
      where status = 'pending' and next_attempt_at <= ${now.toISOString()}::timestamptz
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

type Finish =
  | { status: "sent" }
  | { status: "skipped"; code: string }
  | { status: "failed"; code: string }
  | { status: "retry"; code: string }
  /** code — хід фото («photos.<n>»), інакше "rate_limited". */
  | { status: "rate_limited"; until: Date; code?: string }
  /** code — хід фото («photos.<n>»): записується, щоб наступний прохід продовжив з наступного фото. */
  | { status: "released"; code?: string };

/** Хід надсилання фото рядка: «photos.<n>[.<код помилки>]» в error_code — n фото вже оброблено. */
const PHOTO_PROGRESS_RE = /^photos\.(\d{1,2})(?:\.|$)/;

/** Скільки фото рядка вже оброблено (попередні спроби); 0 — жодного. */
export function photoProgress(errorCode: string | null | undefined): number {
  const m = PHOTO_PROGRESS_RE.exec(errorCode ?? "");
  return m ? Number(m[1]) : 0;
}

/** Код ходу фото (з кодом помилки тексту для повтору). */
export function photoProgressCode(done: number, code?: string): string {
  const base = `photos.${Math.max(0, Math.min(99, Math.trunc(done)))}`;
  return code ? `${base}.${code}` : base;
}

type FinalState = "sent" | "skipped" | "failed" | "deferred";

/** Причина пропуску групи або null (можна надсилати). */
function skipReason(kind: OutboxKind, link: LinkRow | undefined, actor: Actor | null, policy: BotPolicy, now: Date): string | null {
  if (!link || link.status !== "active") return "link_inactive";
  if (!policy.enabled) return "bot_disabled";
  if (!actorIsActive(actor)) return "actor_inactive";
  if (!policyAllowsActor(policy, actor)) return "staff_not_allowed";
  if (!canReceiveKind(actor, kind)) return "forbidden";
  if (isNotificationType(kind) && !typeEnabledFor(toLinkView(link, now).prefs, actor, kind)) return "disabled";
  return null;
}

const OUTCOME: Readonly<Record<Exclude<FinalState, "deferred">, MessengerOutcome>> = { sent: "ok", skipped: "ignored", failed: "error" };

/** Вид із сумами (правило типу amounts — лише типи власника): повідомлення з protect (огляд B3). */
export function withAmounts(kind: OutboxKind): boolean {
  return isNotificationType(kind) && NOTIFICATION_RULES[kind].amounts;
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

    const startedMs = clockMs();
    let lastSendMs = Number.NEGATIVE_INFINITY;
    const lastByChat = new Map<string, number>();
    /** Прив'язки, яким цей прохід більше не надсилає (429 — Telegram просить зачекати). */
    const holdUntil = new Map<string, Date>();
    let budgetSpent = false;

    for (const group of groupRows(rows)) {
      const link = links.get(group.linkId);
      const actor = link ? (actors.get(link.actorId) ?? null) : null;
      /** Записати стан рядків, лічильники й журнал (лише кінцеві стани: sent / skipped / failed). */
      const settle = async (subset: readonly OutboxRow[], f: Finish, transportMs = 0) => {
        const finals = await applyFinish(db, subset, f, nowFn());
        for (const { row, state } of finals) {
          result[state] += 1;
          if (state !== "deferred") await journalRow(db, row, link, actor, OUTCOME[state], transportMs, nowFn());
        }
      };

      if (budgetSpent) {
        await settle(group.rows, { status: "released" });
        continue;
      }
      const held = holdUntil.get(group.linkId);
      if (held) {
        // Хід фото (рядок картки комплектації, частину фото вже надіслано) зберігається.
        const done = group.rows.length === 1 ? photoProgress(group.rows[0]!.errorCode) : 0;
        await settle(group.rows, { status: "rate_limited", until: held, ...(done > 0 ? { code: photoProgressCode(done) } : {}) });
        continue;
      }
      const reason = skipReason(group.kind, link, actor, policy, nowFn());
      if (reason !== null || !link) {
        await settle(group.rows, { status: "skipped", code: reason ?? "link_inactive" });
        continue;
      }
      if (deps.connected && !(await deps.connected(link.address))) {
        await settle(group.rows, { status: "skipped", code: "bot_disconnected" });
        continue;
      }
      const transport = deps.transportFor(link.address);
      if (!transport || transport.channel !== link.channel) {
        await settle(group.rows, { status: "failed", code: "transport_unavailable" });
        continue;
      }

      // Недійсний payload (стара версія / помилка коду) — лише цей рядок failed; решта групи надсилається.
      const valid: Array<{ row: OutboxRow; payload: OutboxPayloads[OutboxKind] }> = [];
      const invalid: OutboxRow[] = [];
      for (const row of group.rows) {
        const payload = parsePayload(row.kind, row.payload);
        if (payload) valid.push({ row, payload });
        else invalid.push(row);
      }
      if (invalid.length > 0) await settle(invalid, { status: "failed", code: "invalid_payload" });
      if (valid.length === 0) continue;
      const sending = valid.map((v) => v.row);

      let rendered: RenderedNotification;
      try {
        rendered = renderNotification(
          group.kind,
          valid.map((v) => v.payload),
          { locale: link.locale === "en" ? "en" : "uk", now: nowFn(), linkLabels: labels },
        );
      } catch (e) {
        logger.warn("messenger.notify_render_failed", { kind: group.kind, ...runtimeErrorLogFields(e) });
        await settle(sending, { status: "failed", code: "render_failed" });
        continue;
      }

      const isPaced = paced(link.address);
      /** Пауза темпу перед повідомленням у чат прив'язки; false — бюджет проходу вичерпано (нічого не надіслано). */
      const pace = async (): Promise<boolean> => {
        if (!isPaced) return true;
        const nowMs = clockMs();
        const wait = Math.max(0, lastSendMs + OUTBOX_PACING.minGapMs - nowMs, (lastByChat.get(link.address) ?? Number.NEGATIVE_INFINITY) + OUTBOX_PACING.perChatGapMs - nowMs);
        if (nowMs + wait - startedMs > budget) return false;
        if (wait > 0) await sleep(wait);
        return true;
      };
      const markSent = () => {
        if (isPaced) {
          lastSendMs = clockMs();
          lastByChat.set(link.address, lastSendMs);
        }
      };

      // Фото перед текстом (лише картка комплектації — вид поза переліками, рядок один). Хід — у error_code рядка.
      const photos = rendered.photos ?? [];
      let photosDone = photos.length > 0 && sending.length === 1 ? Math.min(photoProgress(sending[0]!.errorCode), photos.length) : 0;
      let stopped = false;
      while (photosDone < photos.length) {
        if (!(await pace())) {
          budgetSpent = true;
          await settle(sending, { status: "released", code: photoProgressCode(photosDone) });
          stopped = true;
          break;
        }
        const photo = photos[photosDone]!;
        try {
          await transport.deliver(link.address, [{ kind: "photo", url: photo.url, caption: photo.caption, silent: true }]);
          photosDone += 1;
        } catch (e) {
          const c = classifySendError(e);
          if (c.retryAfterMs !== null) {
            // 429: це фото — наступним проходом (спроба не витрачається), решта рядків цього чату — теж.
            logger.warn("messenger.notify_send_failed", { kind: group.kind, code: c.code, retryAfterMs: c.retryAfterMs });
            const until = new Date(nowFn().getTime() + c.retryAfterMs);
            holdUntil.set(group.linkId, until);
            await settle(sending, { status: "rate_limited", until, code: photoProgressCode(photosDone) });
            stopped = true;
            break;
          }
          if (c.permanent && c.code !== "api_400") {
            // Відмова для всього чату (403 — працівник заблокував бота, 401 / 404 — токен): решта фото й текст так само
            // не дійдуть — рядок завершується одразу, без марних запитів (так само, як відмова на тексті).
            logger.warn("messenger.notify_send_failed", { kind: group.kind, code: c.code, retryAfterMs: null });
            await settle(sending, { status: "failed", code: c.code });
            stopped = true;
            break;
          }
          // Фото не прийнято (адреса, формат, мережа): лише вид і код — без адреси фото; далі наступне фото й текст.
          logger.warn("messenger.notify_photo_failed", { kind: group.kind, code: c.code });
          photosDone += 1;
        } finally {
          markSent();
        }
      }
      if (stopped) continue;
      const progress = photos.length > 0 ? photoProgressCode(photosDone) : null;

      if (!(await pace())) {
        budgetSpent = true;
        await settle(sending, { status: "released", ...(progress ? { code: progress } : {}) });
        continue;
      }

      const sentAtMs = clockMs();
      try {
        await transport.deliver(link.address, [
          {
            kind: "message",
            html: rendered.html,
            ...(rendered.buttons?.length ? { buttons: rendered.buttons } : {}),
            ...(withAmounts(group.kind) ? { protect: true } : {}),
            ...(isQuietHours(nowFn()) ? { silent: true } : {}),
          },
        ]);
        result.messages += 1;
        await settle(sending, { status: "sent" }, clockMs() - sentAtMs);
      } catch (e) {
        const c = classifySendError(e);
        logger.warn("messenger.notify_send_failed", { kind: group.kind, code: c.code, retryAfterMs: c.retryAfterMs });
        if (c.retryAfterMs !== null) {
          const until = new Date(nowFn().getTime() + c.retryAfterMs);
          holdUntil.set(group.linkId, until);
          await settle(sending, { status: "rate_limited", until, ...(progress ? { code: progress } : {}) });
        } else if (c.permanent) {
          await settle(sending, { status: "failed", code: c.code }, clockMs() - sentAtMs);
        } else {
          // Повтор: фото, уже надіслані цією спробою, наступна не повторює (хід + код помилки).
          await settle(sending, { status: "retry", code: progress ? photoProgressCode(photosDone, c.code) : c.code }, clockMs() - sentAtMs);
        }
      } finally {
        markSent();
      }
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

const safeCode = (code: string) => (RESULT_CODE_RE.test(code) ? code : "error");

/** Стан рядків після спроби (CAS status = 'pending'); повертає кінцевий стан кожного рядка. */
async function applyFinish(db: DbOrTx, rows: readonly OutboxRow[], f: Finish, now: Date): Promise<Array<{ row: OutboxRow; state: FinalState }>> {
  if (rows.length === 0) return [];
  const pendingOnly = and(
    inArray(
      messengerOutbox.id,
      rows.map((r) => r.id),
    ),
    eq(messengerOutbox.status, "pending"),
  );
  const all = (state: FinalState) => rows.map((row) => ({ row, state }));
  switch (f.status) {
    case "sent":
      await db
        .update(messengerOutbox)
        .set({ status: "sent", sentAt: now, attempts: sql`${messengerOutbox.attempts} + 1`, errorCode: null })
        .where(pendingOnly);
      return all("sent");
    case "skipped":
      await db.update(messengerOutbox).set({ status: "skipped", errorCode: safeCode(f.code) }).where(pendingOnly);
      return all("skipped");
    case "failed":
      await db
        .update(messengerOutbox)
        .set({ status: "failed", attempts: sql`${messengerOutbox.attempts} + 1`, errorCode: safeCode(f.code) })
        .where(pendingOnly);
      return all("failed");
    case "rate_limited":
      // 429 — не невдача рядка: спроба не витрачається.
      await db.update(messengerOutbox).set({ nextAttemptAt: f.until, errorCode: safeCode(f.code ?? "rate_limited") }).where(pendingOnly);
      return all("deferred");
    case "released":
      await db
        .update(messengerOutbox)
        .set({ nextAttemptAt: now, ...(f.code ? { errorCode: safeCode(f.code) } : {}) })
        .where(pendingOnly);
      return all("deferred");
    case "retry": {
      // Спроби кожного рядка рахуються окремо (у групі можуть бути рядки з різною кількістю спроб).
      const out: Array<{ row: OutboxRow; state: FinalState }> = [];
      for (const row of rows) {
        const attempts = row.attempts + 1;
        const exhausted = attempts >= MESSENGER_LIMITS.outboxMaxAttempts;
        await db
          .update(messengerOutbox)
          .set(
            exhausted
              ? { status: "failed", attempts, errorCode: safeCode(f.code) }
              : { attempts, errorCode: safeCode(f.code), nextAttemptAt: new Date(now.getTime() + outboxBackoffMs(attempts)) },
          )
          .where(and(eq(messengerOutbox.id, row.id), eq(messengerOutbox.status, "pending")));
        out.push({ row, state: exhausted ? "failed" : "deferred" });
      }
      return out;
    }
  }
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
