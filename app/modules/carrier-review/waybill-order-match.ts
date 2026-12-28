/**
 * Зіставлення накладних кабінету перевізника із замовленнями застосунку — чиста функція (без бази й мережі).
 *
 * Навіщо: одну посилку не можна відправити двічі. Власник має бачити, які замовлення вже мають накладну, створену поза
 * застосунком, а захист createWaybill — не дати створити другу. Раніше порівнювався лише текст clientOrder з назвою
 * замовлення, причому всі цифри значення склеювалися в одне число («4009-1» → 40091), тож не знаходилося нічого.
 *
 * Ключі — від найпевнішого до найслабшого (WAYBILL_MATCH_KEYS):
 * - app_shipment / tracking_number / shopify_order_id — точний збіг номера накладної (або місця), номера відстеження з
 *   Shopify чи id замовлення Shopify. Інша країна або дата — лише попередження (одержувач міг змінити адресу);
 * - order_name / order_digits — номер замовлення з тексту накладної. Самого номера НЕ досить: чужий лічильник (інший
 *   магазин, інша програма) легко збігається з нашими номерами. Тому країна й дата мають підходити, а формат номера —
 *   довести себе на багатьох накладних (або на накладних, зіставлених напевно). Не доведено → «можливо», не «так».
 *
 * НІКОЛИ не вгадується: кілька замовлень на одне значення → ambiguous; невідома країна чи дата збігу не підтверджує.
 *
 * possible — замовлення, на які накладна лише схожа: захист createWaybill питає про них людину. Сюди входить і номер
 * замовлення в доведеному форматі з іншою країною чи датою (покупець змінив адресу, накладну створили пізно), і замовлення,
 * до якого накладну прив'язали вручну, хоча її текст називає інше.
 */
import { normalizeWaybillNumber } from "~/modules/finance/core/waybills";

/** Від найпевнішого до найслабшого. */
export const WAYBILL_MATCH_KEYS = ["app_shipment", "tracking_number", "shopify_order_id", "order_name", "order_digits"] as const;
export type WaybillMatchKey = (typeof WAYBILL_MATCH_KEYS)[number];

/**
 * Чому накладну не зіставлено: немає жодного номера; номер є, але такого замовлення немає; підходить кілька замовлень;
 * номер схожий, але інша країна / дата; номер схожий, але формат ще не доведено.
 */
export const WAYBILL_UNMATCHED_REASONS = ["no_identifier", "not_found", "ambiguous", "country_mismatch", "date_mismatch", "unconfirmed_format"] as const;
export type WaybillUnmatchedReason = (typeof WAYBILL_UNMATCHED_REASONS)[number];

/** Зіставлено напевно, але країна одержувача чи дата накладної не така, як у замовленні. */
export const WAYBILL_MATCH_WARNINGS = ["country", "date"] as const;
export type WaybillMatchWarning = (typeof WAYBILL_MATCH_WARNINGS)[number];

export interface MatchOrder {
  id: string;
  orderNumber: string;
  /** gid://shopify/Order/… */
  shopifyOrderId: string | null;
  country: string | null;
  placedAt: string | null;
}

export interface MatchWaybill {
  /** Ключ накладної в межах одного запуску (не показується й не зберігається). */
  ref: string;
  /** Номер накладної та номери її місць (parcels[].number). */
  numbers: readonly string[];
  /** Текст, який створив клієнт (clientOrder / invoice.customerNumber): лише для порівняння, ніколи не показується. */
  clientOrder: string | null;
  customerNumber: string | null;
  country: string | null;
  createdAt: string | null;
}

/** Ключ накладної списку: id кабінету, інакше номер, інакше місце в списку. */
export function waybillRef(s: { id: string | null; number: string | null }, index: number): string {
  return s.id ?? s.number ?? `#${index}`;
}

export interface MatchInput {
  waybills: readonly MatchWaybill[];
  orders: readonly MatchOrder[];
  /** order_external_waybills: номери відстеження, які інший застосунок записав у Shopify. */
  external: readonly { orderId: string; numberNorm: string }[];
  /**
   * Відправлення застосунку (будь-який статус). link — номер прив'язала вручну людина (накладну створив не застосунок):
   * active — прив'язка діє, removed — її знято; null / немає — накладну створив застосунок.
   */
  shipments: readonly {
    orderId: string;
    waybillNumber: string | null;
    trackingNumber: string | null;
    carrierReference: string;
    link?: "active" | "removed" | null;
  }[];
}

/** possible — id замовлень, на які накладна лише схожа (для зіставленої — крім orderIds). */
export type WaybillMatch =
  | { kind: "matched"; by: WaybillMatchKey; orderIds: string[]; warnings: WaybillMatchWarning[]; possible: string[] }
  | { kind: "unmatched"; reason: WaybillUnmatchedReason; possible: string[] };

const DAY = 86_400_000;
/** Накладну створюють від одного дня до замовлення (часові пояси) до 120 днів після нього. */
export const MATCH_DAYS_BEFORE = 1;
export const MATCH_DAYS_AFTER = 120;

/** Формату номера довіряємо, лише коли його підтверджує багато накладних — і значно більше, ніж збіглося б випадково… */
export const FORMAT_MIN_PASS = 5;
export const FORMAT_MIN_PASS_SHARE = 0.6;
export const FORMAT_MIN_HIT_SHARE = 0.3;
export const FORMAT_CHANCE_FACTOR = 2;
export const FORMAT_CHANCE_MARGIN = 3;
/** …або коли його доводять накладні, зіставлені напевно (номер відстеження тощо); вони ж можуть його й спростувати. */
export const FORMAT_MIN_PROOFS = 3;

/** Роздільники переліку номерів в одному полі («4009, 4010», «4009+4010»). */
const LIST_SEPARATORS = /[\s,;|+&]+/;
/** Скільки елементів переліку й груп цифр одного елемента розбирати (захист від завеликих текстів). */
const MAX_LIST_ELEMENTS = 12;
const MAX_DIGIT_GROUPS = 8;

/** Значення поля цілком і кожен елемент переліку окремо. */
export function identifierTokens(value: string | null): string[] {
  const v = value?.trim();
  return v ? [...new Set([v, ...listElements(v)])] : [];
}
const listElements = (v: string) => v.trim().split(LIST_SEPARATORS).filter(Boolean).slice(0, MAX_LIST_ELEMENTS);

/** Найбільша довжина форми значення (довші обрізаються з «…»). */
export const REVIEW_SHAPE_MAX = 24;

/**
 * Форма значення без самого значення: цифра → «9», літера (латиниця / кирилиця) → «A», роздільники «#-_/.:» лишаються,
 * інше → «·». «#1234» → «#9999», «NPLV0000000000» → «AAAA9999999999». Так видно формат номера без номера.
 */
export function valueShape(value: string): string {
  const out = [...value.trim()]
    .map((c) => (/\d/.test(c) ? "9" : /[A-Za-z\u0400-\u04ff]/.test(c) ? "A" : /[#\-_/.:]/.test(c) ? c : "·"))
    .join("");
  return out.length > REVIEW_SHAPE_MAX ? `${out.slice(0, REVIEW_SHAPE_MAX)}…` : out;
}

const nameKey = (v: string) => v.normalize("NFKC").toLowerCase().replace(/[\s#\u2116]/g, "");
const digitGroups = (v: string) => [...v.matchAll(/\d+/g)].map((m) => m[0]);
const withoutZeros = (v: string) => v.replace(/^0+/, "");
const isNumberLength = (v: string) => v.length >= 3 && v.length <= 9;
const gidNumber = (gid: string | null) => (gid ? (/\/(\d{1,20})$/.exec(gid)?.[1] ?? null) : null);
/**
 * Назва замовлення, як у Shopify. Друге замовлення з тією самою назвою застосунок зберігає з кінцем свого id: «#1001 (4321)»
 * (sync.server.ts, insertOrder) — у накладній цього додатка немає, тож для порівняння це та сама назва.
 */
const baseName = (o: Pick<MatchOrder, "orderNumber" | "shopifyOrderId">) =>
  o.orderNumber.replace(/\s*\((\d{4,20})\)$/, (suffix, tail: string) => (gidNumber(o.shopifyOrderId)?.endsWith(tail) ? "" : suffix));
const time = (v: string | null) => (v ? Date.parse(v) : NaN);

function push<K>(m: Map<K, Set<string>>, k: K, v: string) {
  const s = m.get(k);
  if (s) s.add(v);
  else m.set(k, new Set([v]));
}

/**
 * Яка група цифр у назвах замовлень — порядковий номер («#OT26-4009» → 4009): позиція (рахуючи справа) з найбільшою
 * кількістю різних значень.
 */
function runningGroup(orders: readonly MatchOrder[]): number {
  let best = 0;
  let bestN = -1;
  for (let pos = 0; pos < 4; pos++) {
    const distinct = new Set<string>();
    for (const o of orders) {
      const g = digitGroups(baseName(o));
      const v = g[g.length - 1 - pos];
      if (v) distinct.add(v);
    }
    if (distinct.size > bestN) {
      bestN = distinct.size;
      best = pos;
    }
  }
  return best;
}

type Check = "ok" | "country" | "date" | "unknown";
const inWindow = (created: number, placed: number) => created >= placed - MATCH_DAYS_BEFORE * DAY && created <= placed + MATCH_DAYS_AFTER * DAY;

/** Перехресна перевірка: країна одержувача = країна замовлення, накладну створено не раніше й не набагато пізніше за нього. */
function crossCheck(w: MatchWaybill, o: MatchOrder): Check {
  if (!w.country || !o.country) return "unknown";
  if (w.country.toUpperCase() !== o.country.toUpperCase()) return "country";
  const created = time(w.createdAt);
  const placed = time(o.placedAt);
  if (Number.isNaN(created) || Number.isNaN(placed)) return "unknown";
  return inWindow(created, placed) ? "ok" : "date";
}

/** Слабкий кандидат: замовлення, знайдені за назвою або за числом усередині clientOrder / customerNumber. */
interface Candidate {
  key: "order_name" | "order_digits";
  /** Формати, яким належить число (поле + форма + місце числа); хоча б один має бути доведений. */
  formats: string[];
  orderIds: string[];
  needsVote: boolean;
}

interface FormatVotes {
  /** Накладних із цим форматом / з них число є серед наших замовлень / з них підійшли країна й дата. */
  n: number;
  hits: number;
  pass: number;
  /** Скільки збігів підійшло б за країною й датою випадково. */
  chance: number;
  /** Накладні, зіставлені напевно: формат указує на те саме замовлення / на інше. */
  proofs: number;
  refutations: number;
}

export function matchWaybillsToOrders(input: MatchInput): Map<string, WaybillMatch> {
  const orderById = new Map(input.orders.map((o) => [o.id, o]));

  // --- точні ключі ---
  const byShipment = new Map<string, Set<string>>();
  const byLink = { active: new Map<string, Set<string>>(), removed: new Map<string, Set<string>>() };
  const byReference = new Map<string, string>();
  const byExternal = new Map<string, Set<string>>();
  for (const s of input.shipments) {
    if (!s.link) byReference.set(s.carrierReference, s.orderId);
    for (const n of [s.waybillNumber, s.trackingNumber]) {
      const r = normalizeWaybillNumber(n);
      if (r.ok) push(s.link ? byLink[s.link] : byShipment, r.norm, s.orderId);
    }
  }
  for (const e of input.external) push(byExternal, e.numberNorm, e.orderId);

  // --- ключі за назвою й номером замовлення ---
  const pos = runningGroup(input.orders);
  const byGid = new Map<string, string>();
  const byName = new Map<string, Set<string>>();
  const byNumber = new Map<string, Set<string>>();
  const placedByCountry = new Map<string, number[]>();
  let earliest = Infinity;
  for (const o of input.orders) {
    const g = gidNumber(o.shopifyOrderId);
    if (g) byGid.set(g, o.id);
    push(byName, nameKey(baseName(o)), o.id);
    const groups = digitGroups(baseName(o));
    const n = groups[groups.length - 1 - pos];
    if (n && isNumberLength(n)) push(byNumber, withoutZeros(n), o.id);
    const t = time(o.placedAt);
    if (Number.isNaN(t)) continue;
    earliest = Math.min(earliest, t);
    if (o.country) {
      const c = o.country.toUpperCase();
      const list = placedByCountry.get(c);
      if (list) list.push(t);
      else placedByCountry.set(c, [t]);
    }
  }
  /** Ймовірність, що ВИПАДКОВЕ замовлення пройде перехресну перевірку для цієї накладної. */
  const chanceOf = (w: MatchWaybill) => {
    const created = time(w.createdAt);
    if (!w.country || Number.isNaN(created)) return 0;
    const placed = placedByCountry.get(w.country.toUpperCase()) ?? [];
    return placed.filter((p) => inWindow(created, p)).length / Math.max(1, input.orders.length);
  };

  const candidatesOf = (w: MatchWaybill): Candidate[] => {
    const list: Candidate[] = [];
    for (const [field, value] of [["clientOrder", w.clientOrder], ["customerNumber", w.customerNumber]] as const) {
      if (!value?.trim()) continue;
      for (const t of identifierTokens(value)) {
        const found = byName.get(nameKey(t));
        // Назва з літерами («OT4009») сама по собі достатньо особлива; назва лише з цифр потребує доведеного формату (нижче).
        if (found && /\p{L}/u.test(nameKey(t))) list.push({ key: "order_name", formats: [], orderIds: [...found], needsVote: false });
      }
      // ОДНА група цифр = одне число (групи ніколи не склеюються). На число — два формати: форма елемента переліку
      // («4010, 4011» = двічі «9999») і форма всього значення з місцем числа в ньому («4010, 77012»).
      let k = 0;
      for (const element of listElements(value)) {
        digitGroups(element)
          .slice(0, MAX_DIGIT_GROUPS)
          .forEach((g, i) => {
            const formats = [`${field}|element:${valueShape(element)}:${i}`, `${field}|value:${valueShape(value)}:${k++}`];
            if (!isNumberLength(g)) return;
            const found = [...(byNumber.get(withoutZeros(g)) ?? [])];
            const exact = found.some((id) => nameKey(baseName(orderById.get(id)!)) === nameKey(element));
            list.push({ key: exact ? "order_name" : "order_digits", formats, orderIds: found, needsVote: true });
          });
      }
    }
    return list;
  };

  const votes = new Map<string, FormatVotes>();
  /** strong — замовлення, відомі напевно (номер відстеження…): формат правильний, лише якщо вказує саме на них. */
  const vote = (w: MatchWaybill, candidates: readonly Candidate[], strong: readonly string[] | null) => {
    if (!strong && time(w.createdAt) < earliest) return; // старша за всі замовлення застосунку: про формат нічого не каже
    const chance = strong ? 0 : chanceOf(w);
    for (const c of candidates) {
      for (const f of c.formats) {
        const v = votes.get(f) ?? { n: 0, hits: 0, pass: 0, chance: 0, proofs: 0, refutations: 0 };
        votes.set(f, v);
        if (strong) {
          if (c.orderIds.some((id) => strong.includes(id))) v.proofs++;
          else v.refutations++;
          continue;
        }
        v.n++;
        if (c.orderIds.length === 0) continue;
        v.hits++;
        v.chance += chance;
        if (c.orderIds.some((id) => crossCheck(w, orderById.get(id)!) === "ok")) v.pass++;
      }
    }
  };

  // --- прохід 1: точні ключі одразу, слабкі — у голосування за формат ---
  const out = new Map<string, WaybillMatch>();
  const matched = (w: MatchWaybill, by: WaybillMatchKey, found: Iterable<string>, alsoLike: Iterable<string> = []): WaybillMatch => {
    const orderIds = [...new Set(found)];
    const checks = orderIds.flatMap((id) => {
      const o = orderById.get(id);
      return o ? [crossCheck(w, o)] : [];
    });
    const possible = [...new Set(alsoLike)].filter((id) => !orderIds.includes(id));
    return { kind: "matched", by, orderIds, warnings: WAYBILL_MATCH_WARNINGS.filter((c) => checks.includes(c)), possible };
  };
  const rest: { w: MatchWaybill; candidates: Candidate[]; hasText: boolean; active: string[]; removed: string[] }[] = [];
  for (const w of input.waybills) {
    const norms = w.numbers.flatMap((n) => {
      const r = normalizeWaybillNumber(n);
      return r.ok ? [r.norm] : [];
    });
    const idsOf = (index: ReadonlyMap<string, Set<string>>) => [...new Set(norms.flatMap((n) => [...(index.get(n) ?? [])]))];
    const texts = [w.clientOrder, w.customerNumber].filter((v): v is string => Boolean(v?.trim()));
    const candidates = candidatesOf(w);
    const own = idsOf(byShipment);
    const app = own.length > 0 ? own : texts.flatMap(identifierTokens).flatMap((t) => byReference.get(t) ?? []);
    if (app.length > 0) {
      out.set(w.ref, matched(w, "app_shipment", app));
      vote(w, candidates, app);
      continue;
    }
    // Прив'язка вручну — рішення людини, але не доказ: якщо сама накладна називає інше замовлення, воно не губиться (possible).
    const active = idsOf(byLink.active);
    const removed = idsOf(byLink.removed);
    const external = idsOf(byExternal);
    const gids = texts
      .flatMap(digitGroups)
      .filter((g) => g.length >= 10 && g.length <= 20)
      .flatMap((g) => byGid.get(g) ?? []);
    const told = external.length > 0 ? external : gids;
    if (told.length > 0) {
      const by = external.length > 0 ? "tracking_number" : "shopify_order_id";
      out.set(w.ref, active.length > 0 ? matched(w, "app_shipment", active, [...told, ...removed]) : matched(w, by, told, removed));
      vote(w, candidates, told);
      continue;
    }
    // Прив'язка вручну формат лише підтверджує: помилкова не повинна спростувати його для всіх інших накладних.
    const agrees = candidates.some((c) => c.orderIds.some((id) => active.includes(id)));
    vote(w, candidates, agrees ? active : null);
    rest.push({ w, candidates: candidates.filter((c) => c.orderIds.length > 0), hasText: texts.length > 0, active, removed });
  }

  // --- прохід 2: слабкі ключі — лише доведені формати ---
  const confirmed = (f: string) => {
    const v = votes.get(f);
    if (!v || v.refutations > v.proofs) return false;
    if (v.proofs >= FORMAT_MIN_PROOFS && v.proofs >= 2 * v.refutations) return true;
    return (
      v.pass >= FORMAT_MIN_PASS &&
      v.pass / v.hits >= FORMAT_MIN_PASS_SHARE &&
      v.hits / v.n >= FORMAT_MIN_HIT_SHARE &&
      v.pass >= FORMAT_CHANCE_FACTOR * v.chance + FORMAT_CHANCE_MARGIN
    );
  };
  /** Що каже текст накладної (clientOrder / customerNumber). */
  const byText = (w: MatchWaybill, candidates: readonly Candidate[], hasText: boolean): WaybillMatch => {
    if (candidates.length === 0) return { kind: "unmatched", reason: hasText ? "not_found" : "no_identifier", possible: [] };
    const checked = candidates.flatMap((c) =>
      c.orderIds.map((id) => ({ c, id, check: crossCheck(w, orderById.get(id)!), proven: !c.needsVote || c.formats.some(confirmed) })),
    );
    const trusted = checked.filter((x) => x.check === "ok" && x.proven);
    const orderIds = [...new Set(trusted.map((x) => x.id))];
    // Два замовлення в одній посилці — лише якщо в полі перелічено рівно стільки номерів.
    const listed = (w.clientOrder ?? w.customerNumber ?? "")
      .trim()
      .split(LIST_SEPARATORS)
      .filter((t) => /\d{3,}/.test(t)).length;
    const possible = (accept: (x: (typeof checked)[number]) => boolean) => [...new Set(checked.filter(accept).map((x) => x.id))];
    // Накладна, створена РАНІШЕ за замовлення, йому не належить.
    const early = (id: string) => time(w.createdAt) < time(orderById.get(id)!.placedAt) - MATCH_DAYS_BEFORE * DAY;
    if (orderIds.length === 1 || (orderIds.length > 1 && orderIds.length === listed)) {
      // Накладна перелічує кілька номерів: замовлення з них, яке не підійшло за країною чи датою, не губиться.
      const also = listed > 1 ? possible((x) => x.proven && !early(x.id)) : [];
      return matched(w, trusted.some((x) => x.c.key === "order_name") ? "order_name" : "order_digits", orderIds, also);
    }
    if (orderIds.length > 1) return { kind: "unmatched", reason: "ambiguous", possible: orderIds };
    const similar = possible((x) => x.check === "ok" || x.check === "unknown");
    if (similar.length > 0) return { kind: "unmatched", reason: "unconfirmed_format", possible: similar };
    // Номер замовлення в доведеному форматі, але інша країна чи дата: адресу могли змінити, накладну — створити пізно.
    return { kind: "unmatched", reason: checked.some((x) => x.check === "date") ? "date_mismatch" : "country_mismatch", possible: possible((x) => x.proven && !early(x.id)) };
  };
  for (const { w, candidates, hasText, active, removed } of rest) {
    const text = byText(w, candidates, hasText);
    const named = text.kind === "matched" ? text.orderIds : [];
    if (active.length > 0) out.set(w.ref, matched(w, "app_shipment", active, [...named, ...removed]));
    else if (removed.length > 0 && text.kind === "unmatched") out.set(w.ref, matched(w, "app_shipment", removed, text.possible));
    else out.set(w.ref, { ...text, possible: [...new Set([...text.possible, ...removed])].filter((id) => !named.includes(id)) });
  }
  return out;
}

export interface WaybillMatchSummary {
  waybills: number;
  matched: number;
  by: Record<WaybillMatchKey, number>;
  unmatched: Record<WaybillUnmatchedReason, number>;
  warnings: Record<WaybillMatchWarning, number>;
  /** Різних замовлень, які мають хоча б одну накладну. */
  orders: number;
  /** id замовлень із двома й більше накладними (можливе подвійне відправлення). */
  ordersWithSeveral: string[];
}

export function summarizeWaybillMatches(result: ReadonlyMap<string, WaybillMatch>): WaybillMatchSummary {
  const s: WaybillMatchSummary = {
    waybills: result.size,
    matched: 0,
    by: { app_shipment: 0, tracking_number: 0, shopify_order_id: 0, order_name: 0, order_digits: 0 },
    unmatched: { no_identifier: 0, not_found: 0, ambiguous: 0, country_mismatch: 0, date_mismatch: 0, unconfirmed_format: 0 },
    warnings: { country: 0, date: 0 },
    orders: 0,
    ordersWithSeveral: [],
  };
  const perOrder = new Map<string, number>();
  for (const m of result.values()) {
    if (m.kind === "unmatched") {
      s.unmatched[m.reason]++;
      continue;
    }
    s.matched++;
    s.by[m.by]++;
    for (const w of m.warnings) s.warnings[w]++;
    for (const id of m.orderIds) perOrder.set(id, (perOrder.get(id) ?? 0) + 1);
  }
  s.orders = perOrder.size;
  s.ordersWithSeveral = [...perOrder].filter(([, n]) => n > 1).map(([id]) => id);
  return s;
}
