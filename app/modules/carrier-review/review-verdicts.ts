/**
 * Висновки «Звірки з накладними Nova Post»: результат звірки → п'ять рядків для власника — чиста функція.
 *
 * Навіщо: чи працюють захист від дублів і відстеження, власник має бачити одразу, а не шукати серед таблиць. Кожна
 * частина має один висновок: код → речення (npReview.status.<id>.<code>) і тон, а якщо людині треба щось зробити — що
 * саме (npReview.todo.<todo>). Таблиці й кількості лишаються в «Подробицях».
 *
 * Правила:
 * - червоне (problem) — лише замовлення, яким застосунок ще просить накладну, хоча в кабінеті вона вже є, і відстеження,
 *   яке не показує руху посилок;
 * - накладні з іншими умовами (DAP, платить третя особа), створені раніше чи іншим застосунком, — історія, а не помилка;
 * - накладні, старші за перше замовлення застосунку, зіставити неможливо: їх названо окремо, частку зіставлених вони не псують;
 * - «нічого не зіставлено» НІКОЛИ не показується як «дублів немає», а перелік ризиків за неповного зіставлення — як повний;
 * - у params — лише кількості, дати й коди: даних відправника та номерів накладних тут немає.
 */
import type { NovaPostWaybillReview, ReviewCount, ReviewSenderApplyKey, ReviewSettingKey, ReviewSettingRow } from "./nova-post-review";
import type { WaybillReviewOutcome } from "./nova-post-review.server";

export const REVIEW_VERDICT_IDS = ["duplicates", "tracking", "sender", "terms", "products"] as const;
export type ReviewVerdictId = (typeof REVIEW_VERDICT_IDS)[number];

/** ok — працює; attention — варто глянути; problem — треба діяти; neutral — просто довідка. */
export type ReviewVerdictTone = "ok" | "attention" | "problem" | "neutral";

interface VerdictRule {
  tone: ReviewVerdictTone;
  /** Що зробити людині: npReview.todo.<todo>. */
  todo?: string;
  /** Де це зробити (шлях відносно basePath). */
  href?: string;
}

/** Усі можливі висновки (тон — лише звідси; тест перевіряє тексти кожного коду обома мовами). */
export const REVIEW_VERDICT_RULES = {
  duplicates: {
    risk: { tone: "problem", todo: "no_second" },
    risk_partly: { tone: "problem", todo: "no_second_rest" },
    no_waybills: { tone: "neutral" },
    no_orders: { tone: "attention", todo: "sync_store", href: "settings?tab=store" },
    older: { tone: "neutral" },
    reading: { tone: "attention", todo: "wait_reading" },
    no_identifiers: { tone: "attention", todo: "check_cabinet" },
    formats_differ: { tone: "attention", todo: "check_cabinet" },
    not_found: { tone: "attention", todo: "check_cabinet" },
    // Схожа накладна: createWaybill зупиняється на ній (possible_external_waybill), доки її не перевірить людина.
    uncertain: { tone: "attention", todo: "check_similar" },
    mismatch: { tone: "attention", todo: "check_cabinet" },
    partly: { tone: "attention", todo: "check_cabinet" },
    ok: { tone: "ok" },
  },
  tracking: {
    no_numbers: { tone: "neutral" },
    refused: { tone: "problem", todo: "check_key" },
    error: { tone: "problem", todo: "retry" },
    not_found: { tone: "problem", todo: "ask_access" },
    no_status: { tone: "problem", todo: "ask_access" },
    document_only: { tone: "attention", todo: "by_hand" },
    partly: { tone: "attention", todo: "by_hand" },
    ok: { tone: "ok" },
  },
  sender: {
    no_data: { tone: "neutral" },
    differs: { tone: "attention", todo: "check_sender", href: "settings?tab=sender" },
    company: { tone: "attention", todo: "check_company", href: "settings?tab=sender" },
    contact: { tone: "ok" },
    ok: { tone: "ok" },
  },
  terms: {
    no_data: { tone: "neutral" },
    contract_missing: { tone: "attention", todo: "fill_contract" },
    contract_differs: { tone: "attention", todo: "check_contract" },
    history: { tone: "neutral" },
    ok: { tone: "ok" },
  },
  products: {
    no_products: { tone: "neutral" },
    fillable: { tone: "attention" },
    // Питання про товари — одним переліком у «Готовність до запуску» (одна відповідь на товар, а не на кожен варіант).
    missing: { tone: "attention", todo: "fill_products", href: "settings?tab=readiness" },
    ok: { tone: "ok" },
  },
} as const satisfies Record<ReviewVerdictId, Record<string, VerdictRule>>;

export type ReviewVerdictParams = Record<string, string | number>;

export interface ReviewVerdictRow {
  id: ReviewVerdictId;
  tone: ReviewVerdictTone;
  code: string;
  /** Кількості; list — коди полів («senderTin,senderDivision» або «hsCode:12»); date (ISO), reason, incoterm — для підпису. */
  params: ReviewVerdictParams;
  todo: string | null;
  href: string | null;
}

type ReviewOk = Extract<WaybillReviewOutcome, { ok: true }>;

function verdict<I extends ReviewVerdictId>(id: I, code: keyof (typeof REVIEW_VERDICT_RULES)[I] & string, params: ReviewVerdictParams = {}): ReviewVerdictRow {
  const rule = (REVIEW_VERDICT_RULES[id] as Record<string, VerdictRule>)[code]!;
  return { id, code, tone: rule.tone, params, todo: rule.todo ?? null, href: rule.href ?? null };
}

/** Частка накладних, від якої «зіставлено» й «відстежується» — це норма: поодинокі винятки є завжди (накладна не з магазину). */
export const REVIEW_OK_SHARE = 0.9;
const enough = (n: number, total: number) => n >= total * REVIEW_OK_SHARE;

// ------------------------------------------------------------------------------------------------- захист від дублів

/** Довжини номерів у формах («#9999» → 4); 10 і більше цифр — id, а не номер замовлення. */
function numberLengths(shapes: readonly ReviewCount[]): Set<number> {
  const out = new Set<number>();
  for (const s of shapes) {
    const longest = Math.max(0, ...[...s.value.matchAll(/9+/g)].map((m) => m[0].length));
    if (longest >= 3) out.add(Math.min(longest, 10));
  }
  return out;
}

/** Номери замовлень у накладних мають інший вигляд, ніж у магазині (жодної спільної довжини). */
function formatsDiffer(shapes: NovaPostWaybillReview["orders"]["shapes"]): boolean {
  const theirs = numberLengths([...shapes.clientOrder, ...shapes.customerNumber]);
  const ours = numberLengths(shapes.order);
  return theirs.size > 0 && ours.size > 0 && ![...theirs].some((n) => ours.has(n));
}

function duplicates({ review, appOrders }: ReviewOk): ReviewVerdictRow {
  const o = review.orders;
  const older = o.older ?? 0;
  const waybills = o.waybills - older;
  const counts = { matched: o.matched, waybills, older };
  if (o.risk.total > 0) {
    // Ризик видно лише в зіставлених накладних: коли їх мало, перелік неповний — і це треба сказати.
    return enough(o.matched, waybills) ? verdict("duplicates", "risk", { count: o.risk.total }) : verdict("duplicates", "risk_partly", { ...counts, count: o.risk.total });
  }
  if (o.waybills === 0) return verdict("duplicates", "no_waybills");
  if (appOrders.total === 0) return verdict("duplicates", "no_orders");
  if (waybills <= 0) return verdict("duplicates", "older", { waybills: o.waybills, date: appOrders.from ?? "" });
  if (enough(o.matched, waybills)) return verdict("duplicates", "ok", counts);
  const rest = waybills - o.matched;
  // Номери відправлень уже поставлено в чергу читання (queued), і їх досить, щоб пояснити більшість незіставлених.
  if (o.shopify.queued > 0 && o.shopify.notRead * 2 >= rest) return verdict("duplicates", "reading", { ...counts, count: o.shopify.notRead });
  if (o.matched > 0) return verdict("duplicates", "partly", { ...counts, rest });
  const u = o.unmatched;
  // Захист createWaybill знає лише про перші: для накладної з іншою країною чи датою замовлення не визначається зовсім.
  const similar = u.ambiguous + u.unconfirmed_format;
  const mismatch = u.country_mismatch + u.date_mismatch;
  if (u.no_identifier >= u.not_found && u.no_identifier >= similar + mismatch) return verdict("duplicates", "no_identifiers", counts);
  if (similar + mismatch > u.not_found) return verdict("duplicates", similar >= mismatch ? "uncertain" : "mismatch", counts);
  return verdict("duplicates", formatsDiffer(o.shapes) ? "formats_differ" : "not_found", counts);
}

// ------------------------------------------------------------------------------------------------------- відстеження

export const CARRIER_FAILURES = ["refused", "limit", "unavailable", "rejected"] as const;
export type CarrierFailure = (typeof CARRIER_FAILURES)[number];

/** Чому Nova Post не відповів як слід: за HTTP-статусом, а без нього — за видом помилки («auth: …», carrierErrorText). */
export function carrierFailure(status: number | null, error: string): CarrierFailure {
  const kind = /^([a-z_]+):/.exec(error)?.[1];
  if (status === 401 || status === 403 || kind === "auth") return "refused";
  if (status === 429) return "limit";
  if (status === null ? kind === "rejected" : status < 500) return "rejected";
  return "unavailable";
}

function tracking({ tracking: check }: ReviewOk): ReviewVerdictRow {
  // «Невідомий статус» — накладну знайдено, але де посилка, з відповіді не зрозуміло: до «показує стан» такі не входять.
  const known = check.returned - (check.statuses.find((s) => s.value === "unknown")?.n ?? 0);
  const counts = { known, requested: check.requested };
  if (check.requested === 0) return verdict("tracking", "no_numbers");
  if (check.error !== null) {
    const reason = carrierFailure(null, check.error);
    return reason === "refused" ? verdict("tracking", "refused") : verdict("tracking", "error", { reason });
  }
  if (check.returned === 0) return verdict("tracking", "not_found", { requested: check.requested });
  if (known <= 0) return verdict("tracking", "no_status", { returned: check.returned, requested: check.requested });
  if (check.documentOnly >= known) return verdict("tracking", "document_only", counts);
  return verdict("tracking", enough(known, check.requested) ? "ok" : "partly", counts);
}

// -------------------------------------------------------------------------------------------- відправник і умови

/** Рядки «застосунок ↔ накладні» для «Даних відправника» і «Умов поставки й мита» (разом — REVIEW_SETTING_KEYS). */
export const REVIEW_SENDER_KEYS = ["senderTin", "senderCompany", "senderDivision", "senderName", "senderPhone", "senderEmail"] as const satisfies readonly ReviewSettingKey[];
export const REVIEW_TERM_KEYS = ["incoterm", "payerFeesCustoms", "exportReason", "invoiceType", "payerType", "payerContract"] as const satisfies readonly ReviewSettingKey[];
/** Контакти можуть бути іншими (інший працівник, інший номер) — на створення накладної це не впливає. */
const CONTACT_KEYS: ReadonlySet<ReviewSettingKey> = new Set(["senderName", "senderPhone", "senderEmail"]);

export function settingRowsOf(review: NovaPostWaybillReview, keys: readonly ReviewSettingKey[]): ReviewSettingRow[] {
  return keys.flatMap((key) => review.settings.find((r) => r.key === key) ?? []);
}

const listOf = (rows: readonly ReviewSettingRow[]) => rows.map((r) => r.key).join(",");

function sender({ review }: ReviewOk): ReviewVerdictRow {
  const rows = settingRowsOf(review, REVIEW_SENDER_KEYS).filter((r) => r.verdict !== "no_data");
  if (rows.length === 0) return verdict("sender", "no_data");
  // «Частково» (mixed) — наше значення є в прийнятих накладних, тож воно правильне.
  const differs = rows.filter((r) => r.verdict === "differs");
  const main = differs.filter((r) => !CONTACT_KEYS.has(r.key));
  if (main.length === 1 && main[0]!.key === "senderCompany") return verdict("sender", "company");
  if (main.length > 0) return verdict("sender", "differs", { list: listOf(main) });
  return differs.length > 0 ? verdict("sender", "contact", { list: listOf(differs) }) : verdict("sender", "ok");
}

function terms({ review }: ReviewOk): ReviewVerdictRow {
  const rows = settingRowsOf(review, REVIEW_TERM_KEYS);
  const ours = (key: ReviewSettingKey) => rows.find((r) => r.key === key)?.ours ?? "";
  const contract = rows.find((r) => r.key === "payerContract");
  if (contract && !contract.oursFilled && ours("payerType") === "Sender") return verdict("terms", "contract_missing");
  // Договір порівнюється лише в накладних, які оплачуємо ми, тож інший номер тут — не «чужа накладна».
  if (contract?.verdict === "differs") return verdict("terms", "contract_differs");
  const compared = rows.filter((r) => r.key !== "payerContract" && r.verdict !== "no_data");
  if (compared.length === 0) return verdict("terms", "no_data");
  const other = compared.filter((r) => r.verdict !== "match");
  return other.length > 0 ? verdict("terms", "history", { incoterm: ours("incoterm"), list: listOf(other) }) : verdict("terms", "ok", { incoterm: ours("incoterm") });
}

// ------------------------------------------------------------------------------------------------------------- товари

/** Без цих даних справжня накладна не створюється (опис українською — необов'язковий). */
const REQUIRED_PRODUCT_FIELDS = ["hsCode", "countryOfOrigin", "customsDescription", "material", "weightGrams"] as const;

/** Скільки порожніх полів заповнить план. */
export function plannedFields(review: NovaPostWaybillReview): number {
  return Object.values(review.products.fill).reduce((sum, n) => sum + n, 0);
}

function products({ review }: ReviewOk): ReviewVerdictRow {
  const p = review.products;
  if (p.variants === 0) return verdict("products", "no_products");
  if (review.plan.length > 0) return verdict("products", "fillable", { count: plannedFields(review), rows: review.plan.length });
  const missing = REQUIRED_PRODUCT_FIELDS.filter((f) => p.missing[f] > 0);
  return missing.length > 0
    ? verdict("products", "missing", { list: missing.map((f) => `${f}:${p.missing[f]}`).join(",") })
    : verdict("products", "ok", { count: p.variants });
}

// ----------------------------------------------------------------------------------------------------------- разом

const VERDICTS: Record<ReviewVerdictId, (outcome: ReviewOk) => ReviewVerdictRow> = { duplicates, tracking, sender, terms, products };

/** П'ять висновків — завжди всі й завжди в одному порядку. */
export function reviewVerdicts(outcome: ReviewOk): ReviewVerdictRow[] {
  return REVIEW_VERDICT_IDS.map((id) => VERDICTS[id](outcome));
}

/**
 * Результат звірки після успішного «Заповнити порожні поля» чи «Взяти з накладних»: заповнених полів уже не бракує, а
 * взяте з накладних значення з ними збігається. Без нового запиту до Nova Post — накладні від цього не змінилися.
 */
export function reviewAfterApply(review: NovaPostWaybillReview, done: { plan: boolean; sender: readonly ReviewSenderApplyKey[] }): NovaPostWaybillReview {
  const p = review.products;
  const left = { ...p.missing };
  const noFill = { ...p.fill };
  for (const field of Object.keys(noFill) as (keyof typeof noFill)[]) {
    if (done.plan) left[field] = Math.max(0, left[field] - noFill[field]);
    noFill[field] = 0;
  }
  const taken: ReadonlySet<ReviewSettingKey> = new Set(done.sender);
  return {
    ...review,
    settings: review.settings.map((r) =>
      taken.has(r.key) ? { ...r, oursFilled: true, verdict: "match", theirs: [{ value: "same", n: r.theirs.reduce((sum, c) => sum + c.n, 0) }], shown: undefined } : r,
    ),
    ...(done.plan ? { plan: [], products: { ...p, missing: left, fill: noFill } } : {}),
  };
}
