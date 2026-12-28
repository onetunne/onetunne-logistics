/**
 * Накладні кабінету Nova Post, яких застосунок НЕ створював, і замовлення, яким вони належать (state.nova_post_cabinet).
 *
 * Навіщо: замовлення, на яке вже є накладна (кабінет або інший застосунок), не повинно отримати другу — це друге
 * відправлення товару. Стан записує refreshCabinet (cabinet.server.ts: щоденна звірка й кнопка власника), читає захист
 * createWaybill. Записується лише службове: номери накладних і id наших замовлень — без країн, імен і текстів клієнта.
 *
 * Стан ПАМ'ЯТАЄ попередні читання (mergeCabinetState): кабінет показує лише останні накладні (23.12.2026 і 28.12.2026 їх було
 * рівно по 98, хоча 20 із них — уже інші), тож накладна з часом зникає зі списку, а посилка лишається.
 */
import { readAppState, writeAppState, type AppStateSlot } from "~/modules/settings/app-state.server";
import { boundShop } from "~/modules/shopify-sync/store-binding.server";
import type { ServiceContext } from "~/server/types";
import { MATCH_DAYS_AFTER, MATCH_DAYS_BEFORE } from "./waybill-order-match";

/** Версія форми стану: зміна структури CabinetState → нова версія (старий запис не читається). */
export const CABINET_STATE_FORMAT = 1;

export interface CabinetMatch {
  /** Номер накладної, як його дає normalizeWaybillNumber. */
  number: string;
  /** Наші замовлення (orders.id), яким вона належить. */
  orderIds: string[];
  /** true — зіставлено; false — лише схожа (формат номера не доведено, підходить кілька замовлень, інша країна чи дата). */
  certain: boolean;
  /** Останнє читання, у якому кабінет показав цю накладну. */
  seenAt: string;
}

export interface CabinetState {
  /** Початок читання: накладних, створених пізніше, тут може не бути. */
  readAt: string;
  /** Прочитано весь список, який показує кабінет. Це НЕ всі накладні за весь час: давніших кабінет може вже не показувати. */
  complete: boolean;
  /**
   * Усі накладні, створені від цього моменту до readAt, прочитано (цим читанням або попередніми, що з ним перекриваються);
   * null — межі немає: кабінет зовсім порожній (complete) або прочитано лише частину невпорядкованого списку.
   */
  coveredSince: string | null;
  /** Чинні накладні, створені НЕ застосунком, із замовленнями, яким вони належать (або на які схожі). */
  matches: CabinetMatch[];
  /** Номери, які сам кабінет показує видаленими (нормалізовані). */
  deleted: string[];
}

const DAY_MS = 86_400_000;
/** Скільки пам'ятати накладні, яких кабінет уже не показує: пізніше їх і так не порівнюють із замовленнями (MATCH_DAYS_AFTER). */
export const CABINET_MEMORY_DAYS = MATCH_DAYS_AFTER + MATCH_DAYS_BEFORE;
/** Межі розміру стану (APP_STATE_MAX_CHARS): найдовше не бачені накладні забуваються раніше за CABINET_MEMORY_DAYS. */
export const CABINET_MAX_MATCHES = 2_500;
const MAX_DELETED = 1_000;

type Coverage = Pick<CabinetState, "complete" | "coveredSince">;
/** Від якого моменту прочитано все: -Infinity — пропустити нічого (повний список порожній або зовсім без дат), NaN — невідомо. */
const coverStart = (s: Coverage) => (s.coveredSince !== null ? Date.parse(s.coveredSince) : s.complete ? -Infinity : NaN);

/**
 * Чи прочитано всі накладні, які могли б належати замовленню, оформленому в цей момент (так само, як зіставлення, — із
 * запасом MATCH_DAYS_BEFORE). false — «накладної немає» стверджувати не можна.
 */
export function cabinetCovers(state: Coverage, placedAt: Date): boolean {
  return coverStart(state) <= placedAt.getTime() - MATCH_DAYS_BEFORE * DAY_MS;
}

/**
 * Нове читання + відоме з попередніх. listed — номери ВСІХ чинних накладних нового списку (і не зіставлених).
 * - Зіставлена накладна забувається, лише якщо кабінет показує її видаленою, у новому списку вона вже не належить замовленню
 *   або її не видно понад CABINET_MEMORY_DAYS. Сама відсутність у списку нічого не доводить: видалену кабінет позначає.
 * - Прочитаний проміжок продовжується назад, поки читання перекриваються.
 * - Читання без межі (частина невпорядкованого списку) і раптом порожній кабінет не доводять нічого: момент і межа лишаються
 *   попередні — тож перед створенням накладної кабінет прочитають знову, — а нові збіги додаються.
 */
export function mergeCabinetState(previous: CabinetState | null, read: CabinetState, listed: ReadonlySet<string>): CabinetState {
  if (!previous) return read;
  const gone = new Set(read.deleted);
  const known = previous.matches.filter((m) => !listed.has(m.number) && !gone.has(m.number)).sort((a, b) => b.seenAt.localeCompare(a.seenAt));
  // Забуті накладні створено не пізніше, ніж їх бачили востаннє, — тож від цього моменту прочитане й далі повне.
  const room = Math.max(0, CABINET_MAX_MATCHES - read.matches.length);
  const oldest = Math.max(Date.parse(read.readAt) - CABINET_MEMORY_DAYS * DAY_MS, known.length > room ? Date.parse(known[room]!.seenAt) + 1 : 0);
  const matches = [...read.matches, ...known.slice(0, room).filter((m) => Date.parse(m.seenAt) >= oldest)];
  const deleted = [...new Set([...read.deleted, ...previous.deleted.filter((n) => !listed.has(n))])].slice(0, MAX_DELETED);
  const start = coverStart(read);
  const before = coverStart(previous);
  const provesNothing = start === -Infinity ? before !== -Infinity : Number.isNaN(start) && Number.isFinite(before);
  if (provesNothing) return { ...previous, matches, deleted };
  if (!Number.isFinite(start)) return { ...read, matches, deleted };
  const since = Date.parse(previous.readAt) >= start && before < start ? before : start;
  return { ...read, coveredSince: new Date(Math.max(since, oldest)).toISOString(), matches, deleted };
}

type StateContext = Pick<ServiceContext, "db" | "mode">;

async function slotOf(ctx: StateContext): Promise<AppStateSlot> {
  return { key: "state.nova_post_cabinet", format: CABINET_STATE_FORMAT, shop: ctx.mode === "production" ? await boundShop(ctx.db) : null };
}

/** Останній прочитаний стан кабінету (null — кабінет для цього магазину ще не читали). */
export async function loadCabinetState(ctx: StateContext): Promise<CabinetState | null> {
  return (await readAppState<CabinetState>(ctx.db, await slotOf(ctx)))?.data ?? null;
}

export async function saveCabinetState(ctx: Pick<ServiceContext, "db" | "mode" | "now" | "actor">, state: CabinetState): Promise<void> {
  await writeAppState(ctx.db, await slotOf(ctx), state, { now: ctx.now(), actorId: ctx.actor.id });
}
