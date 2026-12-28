/**
 * Відстеження Nova Post із запасними методами: який метод знає накладні магазину, такий і використовується.
 *
 * Порядок якості — NOVA_POST_TRACKING_SOURCES (tracking-sources.ts). Правила:
 * - метод пам'ятається окремо для кожного формату номерів; поки він працює — один запит на 20 номерів, як і раніше;
 * - 404 — «не знайдено жодного номера» (документовано) → наступний метод, а не 20 окремих запитів;
 * - збій (429, 5xx, мережа, профіль, незрозуміла відповідь) НІКОЛИ не стає «номер невідомий»: якщо нічого не знайдено й хоч
 *   один метод не відповів — помилка, опитування запише збій;
 * - ендпоінт api.novapost.com необов'язковий: чи приймає він той самий ключ, документація не каже, тому його відмова чи
 *   збій не ламають опитування;
 * - бідніший метод раз на добу поступається кращому, якщо той почав знаходити накладні;
 * - «кращий» лише той, хто знає не менше: метод, що не бачить руху посилки, яка за списком кабінету вже їде, списку не
 *   замінює; відповідь без статусу («Undetermined») — те саме, що номер не знайдено.
 */
import { CarrierError, type CarrierCallOptions, type TrackingAttempt, type TrackingMethodState, type TrackingSnapshot } from "../types";
import type { NovaPostClient, NovaPostResponse } from "./client.server";
import { buildTrackingDetails, buildTrackingSnapshots, parseNovaPostErrors, summarizeErrorDetails, type NovaPostFullTracking } from "./mapping";
import {
  hasKnownStatus,
  NOVA_POST_TRACKING_SOURCES,
  numberFormat,
  provesMovement,
  readShipmentList,
  readTrackingHistory,
  type NovaPostNumberFormat,
  type NovaPostTrackingSource,
} from "./tracking-sources";

const HOUR = 3_600_000;
/** Номерів на один запит (документація називає межі 100 і 200 без методу — беремо із запасом). */
export const TRACKING_BATCH = 20;
/** Як часто перевіряти, чи не запрацював кращий метод (якщо відомий лише стан документа — частіше). */
export const UPGRADE_EVERY_MS = 24 * HOUR;
export const UPGRADE_EVERY_DOCUMENT_MS = 6 * HOUR;
/** Кращий метод не відповів через збій, а не відсутність даних — пробуємо знову скоро. */
export const UPGRADE_AFTER_FAILURE_MS = HOUR / 6;
/** api.novapost.com відмовив ключу — стільки часу його не питаємо. */
export const WORLD_REFUSED_MS = 24 * HOUR;
/** Повних обходів методів за вікно: одне опитування має до 10 частин по 20 номерів. */
export const WALK_WINDOW_MS = HOUR / 2;
export const WALK_LIMIT = 2;
/** Один метод не може з'їсти весь час виклику (зовнішній signal діє теж). */
const REQUEST_TIMEOUT_MS = 10_000;
/** Найбільше додаткових запитів, коли РОБОЧИЙ метод відхилив пакет через один номер. */
const SPLIT_LIMIT = 10;
const LIST_PAGE_SIZE = 100;
const LIST_MAX_PAGES = 5;
/** Збережений стан, старший за це, не відновлюється. */
const STATE_MAX_AGE_MS = 14 * 24 * HOUR;
const ATTEMPTS_KEPT = 12;

const isWorld = (s: NovaPostTrackingSource) => s === "full_world" || s === "history_world";
const isSource = (v: string): v is NovaPostTrackingSource => (NOVA_POST_TRACKING_SOURCES as readonly string[]).includes(v);

interface Working {
  source: NovaPostTrackingSource;
  /** Метод дав хоч один статус руху (а не лише стан документа). */
  movement: boolean;
  hitAt: number;
  upgradeAt: number;
}
interface Answer {
  snapshots: TrackingSnapshot[];
  reason: string | null;
  status: number;
}
/** Ділити пакет, який метод відхилив: no — ні; after_miss — після запиту; now — цей пакет щойно вже відхилено. */
type SplitMode = "no" | "after_miss" | "now";
interface Walk {
  failure: CarrierError | null;
  /** Відповіді без жодного документованого статусу: повертаються, лише якщо кращого немає. */
  weak: Map<string, TrackingSnapshot>;
}

/** Збій методу (не «номер невідомий»). */
class SourceFailure extends Error {
  constructor(
    readonly error: CarrierError,
    readonly status: number | null,
  ) {
    super(error.message);
  }
}

/** Знімки в порядку номерів; `first` важливіші за `second`. */
function merge(numbers: readonly string[], first: readonly TrackingSnapshot[], second: readonly TrackingSnapshot[]): TrackingSnapshot[] {
  const by = new Map([...second, ...first].map((s) => [s.waybillNumber, s]));
  return numbers.flatMap((n) => by.get(n) ?? []);
}

export class NovaPostTracking {
  private readonly working = new Map<NovaPostNumberFormat, Working>();
  private worldRefusedUntil = 0;
  private walks: number[] = [];
  private attempts: TrackingAttempt[] = [];
  private attemptsAt: string | null = null;

  constructor(
    private readonly client: NovaPostClient,
    private readonly world: NovaPostClient | null,
    private readonly now: () => Date,
  ) {}

  async getTracking(waybillNumbers: readonly string[], opts?: CarrierCallOptions): Promise<TrackingSnapshot[]> {
    const numbers = [...new Set(waybillNumbers.map((n) => n.trim()).filter(Boolean))];
    // «Do not mix identifier formats in the same request» — номери різного формату запитуються окремо.
    const groups = new Map<NovaPostNumberFormat, string[]>();
    for (const n of numbers) groups.set(numberFormat(n), [...(groups.get(numberFormat(n)) ?? []), n]);
    const out: TrackingSnapshot[] = [];
    for (const [format, list] of groups) {
      for (let i = 0; i < list.length; i += TRACKING_BATCH) out.push(...(await this.track(list.slice(i, i + TRACKING_BATCH), format, opts)));
    }
    return merge(numbers, out, []);
  }

  /** Пов'язані відправлення й причини недоставки має лише FullTracking; якщо він не знає цього формату номерів — null без запиту. */
  async getTrackingDetails(waybillNumber: string, opts?: CarrierCallOptions): Promise<TrackingSnapshot | null> {
    const number = waybillNumber.trim();
    if (!number) return null;
    const source = this.working.get(numberFormat(number))?.source ?? "full";
    if (source !== "full" && source !== "full_world") return null;
    const client = source === "full_world" ? this.world : this.client;
    if (!client) return null;
    const res = await client.request<NovaPostFullTracking>("GET", "/shipments/tracking", undefined, {
      query: { "numbers[]": [number], withCreatedOnTheBasis: true, withUndeliveryReason: true },
      signal: opts?.signal,
    });
    if (res.status === 200) {
      const s = buildTrackingDetails(res.body, number);
      return s && source === "full_world" ? { ...s, source, basis: "movement" } : s;
    }
    if (this.missReason(res)) return null;
    throw this.failure("tracking", res).error;
  }

  /** Стан для збереження й показу власнику: без номерів. */
  state(): TrackingMethodState {
    return {
      working: [...this.working].map(([format, w]) => ({ format, source: w.source, movement: w.movement, hitAt: new Date(w.hitAt).toISOString() })),
      attempts: [...this.attempts],
      attemptsAt: this.attemptsAt,
    };
  }

  /** Після перезапуску: метод, який працював, використовується одразу (уже відоме в пам'яті не замінюється). */
  restore(state: TrackingMethodState): void {
    // Щоденна перевірка кращих методів рахується від останньої перевірки, а не від перезапуску.
    const checkedAt = Date.parse(state.attemptsAt ?? "");
    const failedLately = state.attempts.some((a) => a.reason === "unavailable");
    for (const w of state.working) {
      const hitAt = Date.parse(w.hitAt);
      if (!(w.format === "ua" || w.format === "world" || w.format === "other") || !isSource(w.source) || this.working.has(w.format)) continue;
      if (Number.isNaN(hitAt) || this.now().getTime() - hitAt > STATE_MAX_AGE_MS || (isWorld(w.source) && !this.world)) continue;
      const since = Number.isNaN(checkedAt) ? hitAt : Math.min(checkedAt, hitAt);
      this.working.set(w.format, { source: w.source, movement: w.movement, hitAt, upgradeAt: since + (failedLately ? UPGRADE_AFTER_FAILURE_MS : w.movement ? UPGRADE_EVERY_MS : UPGRADE_EVERY_DOCUMENT_MS) });
    }
    if (this.attempts.length === 0) {
      this.attempts = state.attempts.slice(-ATTEMPTS_KEPT);
      this.attemptsAt = state.attemptsAt;
    }
  }

  // ------------------------------------------------------------------------------------------------- план запитів

  private async track(numbers: string[], format: NovaPostNumberFormat, opts?: CarrierCallOptions): Promise<TrackingSnapshot[]> {
    const known = this.working.get(format);
    const walk: Walk = { failure: null, weak: new Map() };
    if (known && this.usable(known.source)) {
      // Метод працює для цього формату: його збій — це збій перевізника, а не привід міняти метод.
      const found = await this.askKnown(known.source, format, numbers, opts);
      if (found.some(hasKnownStatus)) {
        this.remember(format, known.source, found);
        const all = await this.complete(known.source, format, numbers, found, opts);
        const better = await this.improve(format, all, opts);
        return better.length > 0 ? merge(numbers, better, all) : all;
      }
      for (const s of found) walk.weak.set(s.waybillNumber, s);
    }
    const asked = this.working.get(format)?.source;
    // Повних обходів уже досить — лише список власних накладних (один запит).
    if (!this.walkAllowed()) {
      const own = asked === "list" ? [] : await this.askKnown("list", format, numbers, opts);
      return merge(numbers, own, [...walk.weak.values()]);
    }
    this.attempts = [];
    this.attemptsAt = this.now().toISOString();

    // 1. Основний метод — один запит, як і раніше.
    if (asked !== "full") {
      const found = await this.tryAsk("full", format, numbers, walk, opts);
      if (found.length > 0) {
        this.remember(format, "full", found);
        return this.complete("full", format, numbers, found, opts);
      }
    }
    // 2. Список кабінету: які з цих накладних існують і що про них відомо.
    const own = asked === "list" ? [] : await this.tryAsk("list", format, numbers, walk, opts);
    if (own.length > 0) {
      // Метод, який нещодавно працював, міняємо лише за доказом — він не знає посилки, що вже рухалась. Щойно створені
      // накладні йому просто ще невідомі: їхній стан беремо зі списку, а метод лишається.
      const worked = this.working.get(format);
      if (worked && this.now().getTime() - worked.hitAt < UPGRADE_EVERY_MS && own.every((s) => s.basis === "document")) return own;
      // 3. Кращі методи перевіряємо ОДНИМ номером, який точно існує: невідомий сусід у пакеті не зіпсує відповіді.
      const better = await this.findBetter(format, own, NOVA_POST_TRACKING_SOURCES.filter((s) => s !== "list" && !(s === "full" && numbers.length === 1)), walk, opts);
      if (better) {
        // Збій пакетного запиту не скасовує того, що вже отримано зі списку.
        const found = numbers.length === 1 ? [] : await this.askKnown(better.source, format, numbers, opts).catch(() => []);
        return merge(numbers, found.length > 0 ? found : better.found, own);
      }
      this.remember(format, "list", own);
      if (walk.failure) this.working.get(format)!.upgradeAt = this.now().getTime() + UPGRADE_AFTER_FAILURE_MS;
      return own;
    }
    // 4. Список їх теж не знає (інший кабінет, щойно створені або видалені) — решта методів пакетом.
    for (const source of ["full", "full_world", "history", "history_world"] as const) {
      if (source === "full" && numbers.length === 1) continue;
      const found = await this.tryAsk(source, format, numbers, walk, opts, source === "full" ? "now" : "no");
      if (found.length > 0) {
        this.remember(format, source, found);
        return found;
      }
    }
    if (walk.weak.size > 0) return merge(numbers, [...walk.weak.values()], []);
    // Хтось не зміг відповісти → «даних немає», а не «перевізник не знає цих накладних».
    if (walk.failure) throw walk.failure;
    return [];
  }

  /** Робочий метод: збій — помилка виклику; api.novapost.com, що перестав приймати ключ, забувається. */
  private async askKnown(source: NovaPostTrackingSource, format: NovaPostNumberFormat, numbers: string[], opts?: CarrierCallOptions): Promise<TrackingSnapshot[]> {
    try {
      return (await this.ask(source, format, numbers, opts, source === "list" ? "no" : "after_miss")).snapshots;
    } catch (e) {
      if (!(e instanceof SourceFailure)) throw e;
      if (!isWorld(source) || e.error.kind !== "auth") throw e.error;
      this.worldRefusedUntil = this.now().getTime() + WORLD_REFUSED_MS;
      this.working.delete(format);
      return [];
    }
  }

  /** Крок обходу: не знайдено → []; 429 або немає токена робочого ендпоінта → помилка одразу; інші збої запам'ятовуються. */
  private async tryAsk(
    source: NovaPostTrackingSource,
    format: NovaPostNumberFormat,
    numbers: string[],
    walk: Walk,
    opts?: CarrierCallOptions,
    split: SplitMode = "no",
  ): Promise<TrackingSnapshot[]> {
    if (!this.usable(source)) return [];
    try {
      const a = await this.ask(source, format, numbers, opts, split);
      if (a.snapshots.some(hasKnownStatus)) return a.snapshots;
      for (const s of a.snapshots) if (!walk.weak.has(s.waybillNumber)) walk.weak.set(s.waybillNumber, s);
      return [];
    } catch (e) {
      if (!(e instanceof SourceFailure)) throw e;
      if (e.status === 429) throw e.error;
      if (isWorld(source)) {
        if (e.error.kind === "auth") this.worldRefusedUntil = this.now().getTime() + WORLD_REFUSED_MS;
        return [];
      }
      // Немає токена (status null) — решта методів цього ендпоінта теж не відповість. Відмова ОДНОГО методу (403) — ще ні.
      if (e.error.kind === "auth" && e.status === null) throw e.error;
      if (!walk.failure || (e.error.kind === "auth" && walk.failure.kind !== "auth")) walk.failure = e.error;
      return [];
    }
  }

  /** Питає методи про один наявний номер; перший, що його знає, стає робочим. */
  private async findBetter(
    format: NovaPostNumberFormat,
    known: readonly TrackingSnapshot[],
    sources: readonly NovaPostTrackingSource[],
    walk: Walk,
    opts?: CarrierCallOptions,
  ): Promise<{ source: NovaPostTrackingSource; found: TrackingSnapshot[] } | null> {
    // Найпевніший зразок — посилка, яка вже рухалась; далі — прийнятий документ.
    const sample =
      known.find((s) => s.confirmsHandover) ?? known.find((s) => s.basis !== "document") ?? known.find((s) => /^doc:(accepted|issued)$/i.test(s.carrierStatusCode ?? "")) ?? known[0]!;
    for (const source of sources) {
      const found = await this.tryAsk(source, format, [sample.waybillNumber], walk, opts);
      if (found.length === 0) continue;
      if (provesMovement(sample) && !found.some(provesMovement)) {
        // Посилка вже їде, а метод цього не бачить: він знає менше, ніж те, що вже є.
        const last = this.attempts.at(-1);
        if (last) this.attempts = [...this.attempts.slice(0, -1), { ...last, found: 0, reason: "no_status" }];
        continue;
      }
      this.remember(format, source, found);
      return { source, found };
    }
    return null;
  }

  /** Номери, про які метод відстеження нічого не каже (щойно створені, видалені в кабінеті), — стан зі списку, один запит. */
  private async complete(source: NovaPostTrackingSource, format: NovaPostNumberFormat, numbers: string[], found: TrackingSnapshot[], opts?: CarrierCallOptions): Promise<TrackingSnapshot[]> {
    const sure = found.filter(hasKnownStatus);
    if (source === "list" || sure.length >= numbers.length) return found;
    const have = new Set(sure.map((s) => s.waybillNumber));
    // Основні дані вже є: збій цього запиту їх не скасовує.
    const extra = await this.ask("list", format, numbers.filter((n) => !have.has(n)), opts, "no").catch(() => null);
    return extra ? merge(numbers, [...sure, ...extra.snapshots], found) : found;
  }

  /** Працює бідніший метод — час від часу перевіряємо кращі (збій перевірки нічого не змінює). */
  private async improve(format: NovaPostNumberFormat, snapshots: readonly TrackingSnapshot[], opts?: CarrierCallOptions): Promise<TrackingSnapshot[]> {
    const w = this.working.get(format);
    const now = this.now().getTime();
    if (!w || w.source === "full" || now < w.upgradeAt || snapshots.length === 0) return [];
    w.upgradeAt = now + (w.movement ? UPGRADE_EVERY_MS : UPGRADE_EVERY_DOCUMENT_MS);
    this.attempts = [];
    this.attemptsAt = this.now().toISOString();
    const better = NOVA_POST_TRACKING_SOURCES.slice(0, NOVA_POST_TRACKING_SOURCES.indexOf(w.source));
    const walk: Walk = { failure: null, weak: new Map() };
    const found = await this.findBetter(format, snapshots, better, walk, opts).catch(() => null);
    if (!found && walk.failure) w.upgradeAt = now + UPGRADE_AFTER_FAILURE_MS;
    return found?.found ?? [];
  }

  private usable(source: NovaPostTrackingSource): boolean {
    return !isWorld(source) || (this.world !== null && this.now().getTime() >= this.worldRefusedUntil);
  }

  private walkAllowed(): boolean {
    const now = this.now().getTime();
    this.walks = this.walks.filter((t) => now - t < WALK_WINDOW_MS);
    if (this.walks.length >= WALK_LIMIT) return false;
    this.walks.push(now);
    return true;
  }

  private remember(format: NovaPostNumberFormat, source: NovaPostTrackingSource, snapshots: readonly TrackingSnapshot[]) {
    const now = this.now().getTime();
    const movement = snapshots.some((s) => s.basis !== "document");
    const prev = this.working.get(format);
    const same = prev?.source === source;
    this.working.set(format, {
      source,
      movement: movement || (same && prev.movement),
      hitAt: now,
      upgradeAt: same ? prev.upgradeAt : now + (movement ? UPGRADE_EVERY_MS : UPGRADE_EVERY_DOCUMENT_MS),
    });
  }

  // ------------------------------------------------------------------------------------------------------ запити

  private async ask(source: NovaPostTrackingSource, format: NovaPostNumberFormat, numbers: string[], opts: CarrierCallOptions | undefined, split: SplitMode): Promise<Answer> {
    const note = (found: number, status: number | null, reason: string | null) => {
      this.attempts = [...this.attempts, { source, format, requested: numbers.length, found, status, reason }].slice(-ATTEMPTS_KEPT);
    };
    try {
      const budget = split === "no" ? null : { left: SPLIT_LIMIT };
      const a =
        source === "list"
          ? await this.askList(numbers, opts)
          : budget && split === "now"
            ? await this.askHalves(source, numbers, opts, budget, { reason: "not_found", status: 404 })
            : await this.askTracking(source, numbers, opts, budget);
      const known = a.snapshots.filter(hasKnownStatus).length;
      note(known, a.status, known > 0 ? null : a.snapshots.length > 0 ? "no_status" : a.reason);
      return a;
    } catch (e) {
      // Помилка мережі або токена приходить із клієнта як CarrierError — HTTP-статусу немає.
      const f = e instanceof SourceFailure ? e : e instanceof CarrierError ? new SourceFailure(e, null) : null;
      if (!f) throw e;
      note(0, f.status, f.error.kind);
      throw f;
    }
  }

  private signal(opts?: CarrierCallOptions): AbortSignal {
    const own = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    return opts?.signal ? AbortSignal.any([opts.signal, own]) : own;
  }

  private async askTracking(source: NovaPostTrackingSource, numbers: string[], opts: CarrierCallOptions | undefined, split: { left: number } | null): Promise<Answer> {
    const client = isWorld(source) ? this.world : this.client;
    if (!client) return { snapshots: [], reason: "not_found", status: 0 };
    const history = source === "history" || source === "history_world";
    const res = await client.request<unknown>("GET", history ? "/shipments/tracking/history" : "/shipments/tracking", undefined, {
      query: { "numbers[]": numbers },
      signal: this.signal(opts),
    });
    if (res.status === 200) {
      if (history) {
        const a = readTrackingHistory(res.body, numbers, source, this.now());
        if (a.malformed) throw this.failure("tracking history", res, "unexpected response");
        return { snapshots: a.snapshots, reason: a.snapshots.length > 0 ? null : a.foreign ? "other_numbers" : "empty", status: 200 };
      }
      if (!res.body || typeof res.body !== "object" || Array.isArray(res.body)) throw this.failure("tracking", res, "unexpected response");
      const body = res.body as NovaPostFullTracking;
      const found = buildTrackingSnapshots(body, numbers);
      const others = Array.isArray(body.currentStatus) && body.currentStatus.length > 0;
      // Знімки основного методу — рівно як раніше (без source); другий ендпоінт позначено.
      const snapshots: TrackingSnapshot[] = source === "full" ? found : found.map((s) => ({ ...s, source, basis: "movement" as const }));
      return { snapshots, reason: snapshots.length > 0 ? null : others ? "other_numbers" : "empty", status: 200 };
    }
    const reason = this.missReason(res);
    if (!reason) throw this.failure("tracking", res);
    return split ? this.askHalves(source, numbers, opts, split, { reason, status: res.status }) : { snapshots: [], reason, status: res.status };
  }

  /** Один поганий номер міг зіпсувати весь пакет: ділимо навпіл, але не більше SPLIT_LIMIT додаткових запитів. */
  private async askHalves(source: NovaPostTrackingSource, numbers: string[], opts: CarrierCallOptions | undefined, split: { left: number }, miss: { reason: string; status: number }): Promise<Answer> {
    if (numbers.length === 1 || split.left < 2) return { snapshots: [], ...miss };
    split.left -= 2;
    const half = Math.ceil(numbers.length / 2);
    const a = await this.askTracking(source, numbers.slice(0, half), opts, split);
    const b = await this.askTracking(source, numbers.slice(half), opts, split);
    const snapshots = [...a.snapshots, ...b.snapshots];
    return { snapshots, reason: snapshots.length > 0 ? null : miss.reason, status: miss.status };
  }

  /** GET /shipments: спершу з numbers[]; сторінки — лише якщо відповідь доводить, що фільтр не діє (як findShipmentByReference). */
  private async askList(numbers: string[], opts?: CarrierCallOptions): Promise<Answer> {
    const page = async (query: Record<string, string[] | number>) => {
      const res = await this.client.request<unknown>("GET", "/shipments", undefined, { query, signal: this.signal(opts) });
      if (res.status !== 200) {
        const reason = this.missReason(res);
        if (!reason) throw this.failure("shipment list", res);
        return { status: res.status, reason, answer: null };
      }
      const answer = readShipmentList(res.body, numbers, this.now());
      if (answer.malformed) throw this.failure("shipment list", res, "unexpected response");
      return { status: 200, reason: null, answer };
    };
    const first = await page({ "numbers[]": numbers, limit: LIST_PAGE_SIZE });
    if (!first.answer) return { snapshots: [], reason: first.reason, status: first.status };
    const found = new Map(first.answer.snapshots.map((s) => [s.waybillNumber, s]));
    if (first.answer.foreign) {
      for (let n = 1; n <= LIST_MAX_PAGES && found.size < numbers.length; n++) {
        const next = await page({ limit: LIST_PAGE_SIZE, page: n });
        if (!next.answer) break;
        for (const s of next.answer.snapshots) if (!found.has(s.waybillNumber)) found.set(s.waybillNumber, s);
        if (next.answer.lastPage === null || n >= next.answer.lastPage) break;
      }
    }
    return { snapshots: [...found.values()], reason: found.size > 0 ? null : first.answer.foreign ? "other_numbers" : "not_found", status: 200 };
  }

  /** 404 / 422 саме про НОМЕРИ → причина; профіль, шлюз та інше → null (це збій, а не «номер невідомий»). */
  private missReason(res: NovaPostResponse<unknown>): string | null {
    if (res.status !== 404 && res.status !== 422) return null;
    const messages = parseNovaPostErrors(res.errorBody, res.errorText)
      .map((d) => d.message.toLowerCase())
      .join(" | ");
    if (/cid profile|internal typeerror/.test(messages)) return null;
    if (res.status === 404) return "not_found";
    return /do not belong/.test(messages) ? "not_owned" : "bad_format";
  }

  private failure(action: string, res: NovaPostResponse<unknown>, note?: string): SourceFailure {
    const details = parseNovaPostErrors(res.errorBody, note ?? res.errorText);
    const summary = summarizeErrorDetails(details);
    const profile = details.some((d) => /cid profile not found/i.test(d.message));
    const kind = res.status === 401 || res.status === 403 || profile ? "auth" : "unavailable";
    return new SourceFailure(new CarrierError(kind, "nova_post", `Nova Post ${action} failed (${res.status})${summary ? `: ${summary}` : ""}`, details), res.status);
  }
}
