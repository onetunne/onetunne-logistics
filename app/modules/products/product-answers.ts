/**
 * «Одна відповідь на товар»: питання власнику про митні дані й вагу товарів («Готовність до запуску», лише власник).
 * Чистий модуль (його імпортує і компонент): типи, групування, підказки. Читання й запис — product-answers.server.ts.
 *
 * Навіщо: моделей і кольорів десятки, а HS-код, опис, матеріал і країна в них спільні. Власник відповідає один раз на товар і
 * один раз на всі сталеві WHEELIE BAR, а не заповнює десятки клітинок.
 *
 * НІКОЛИ не заповнювати без відповіді власника: значення з його накладних лише показуються. Інший застосунок міг ставити одне
 * значення для всіх товарів, тому підказка ніде не названа правильною, а HS-код наперед не вибрано.
 */
import { normalizeCatalogName } from "~/lib/catalog-name";
import type { ReviewProducts } from "~/modules/carrier-review/nova-post-review";
import type { VariantCustomsFields } from "./customs-overrides";
import type { WheelieBarAskReason, WheelieBarVerdict } from "./wheelie-bar";

export const PRODUCT_ANSWERS_INTENT = "saveProductAnswers";

export const PRODUCT_ANSWER_FIELDS = ["hsCode", "customsDescription", "material", "countryOfOrigin", "weightGrams"] as const;
export type ProductAnswerField = (typeof PRODUCT_ANSWER_FIELDS)[number];

export const PRODUCT_ANSWER_HINT_FIELDS = ["hsCode", "customsDescription", "material"] as const satisfies readonly ProductAnswerField[];
export type ProductAnswerHintField = (typeof PRODUCT_ANSWER_HINT_FIELDS)[number];

/** Ключ групи «усі сталеві WHEELIE BAR»; інші групи — products.id. */
export const WHEELIE_BAR_GROUP = "wheelie_bar";
/** Значення перемикача HS-коду: «Інший код» (сам код — у полі hsCodeOther) і «Поки не знаю» (без відповіді). */
export const HS_CODE_OTHER = "other";
export const HS_CODE_SKIP = "skip";
/** Скільки підказок на поле і скільки назв без ваги показувати. */
export const PRODUCT_ANSWER_HINTS_LIMIT = 5;
export const WITHOUT_WEIGHT_LIMIT = 12;

/** Чому «Steel» не записано автоматично (wheelie-bar.ts); cleared — записали, але матеріал потім очистили. */
export type MaterialAskReason = WheelieBarAskReason | "cleared";

export interface ProductAnswerHint {
  value: string;
  /** Рядків митних інвойсів у прийнятих накладних. */
  n: number;
  /** true — рядки товарів цієї групи; false — усіх накладних (лише HS-код групи, яка ще не їздила). */
  own: boolean;
  /** Те саме значення стоїть і в рядках інших товарів: можливо, це загальне значення іншого застосунку. */
  shared?: boolean;
}

export interface ProductAnswerGroup {
  /** "wheelie_bar" — усі сталеві WHEELIE BAR разом (одна відповідь); інакше products.id. */
  key: string;
  kind: "wheelie_bar" | "product";
  /** Назви товарів групи (для kind "product" — одна). Не персональні дані. */
  titles: string[];
  /** Товари, які бачить власник: форма надсилає їх назад, відповідь не застосовується ні до чого іншого. */
  productIds: string[];
  /** Чинних варіантів групи. */
  variants: number;
  /** Скільком чинним варіантам бракує поля (лише поля з n > 0). */
  missing: Partial<Record<ProductAnswerField, number>>;
  /** Значення з прийнятих накладних (збережена звірка), найчастіші першими. */
  hints: Partial<Record<ProductAnswerHintField, ProductAnswerHint[]>>;
  /** Відомі ваги варіантів групи, г (за зростанням, без повторів). */
  knownWeights: number[];
  /** Назви того, що без ваги (≤ WITHOUT_WEIGHT_LIMIT): варіанти; у кількох товарах — товар, якщо ваги немає в жодного його варіанта. */
  withoutWeight: string[];
  /** Скільки варіантів без ваги ще не названо (немає — названо всі). */
  withoutWeightMore?: number;
  /** MaterialAskReason: схоже на WHEELIE BAR, але «Steel» автоматично не записано; null — звичайне питання про матеріал. */
  materialAsk: string | null;
}

export type ProductAnswerResult =
  | { ok: true; key: string; filled: Partial<Record<ProductAnswerField, number>>; revalidated: number }
  | { ok: false; key: string | null; reason: "nothing_entered" | "invalid" | "changed" | "nothing_to_fill"; field?: ProductAnswerField };

/** Чинний варіант (активний товар, не видалений) з ефективними значеннями: перевизначення застосунку → інакше Shopify. */
export interface AnswerVariant {
  id: string;
  productId: string;
  productTitle: string;
  variantTitle: string;
  verdict: WheelieBarVerdict;
  /** Правило WHEELIE BAR уже заповнювало матеріал цього варіанта (wheelie-bar-material.server.ts). */
  materialFilledBefore: boolean;
  values: Pick<VariantCustomsFields, ProductAnswerField>;
}

/** Перемикач HS-коду + вписаний код → відповідь (порожньо — відповіді немає); спільне для форми й сервера. */
export function hsCodeAnswer(choice: string, other: string): string {
  if (choice === HS_CODE_SKIP) return "";
  return (choice === "" || choice === HS_CODE_OTHER ? other : choice).trim();
}

/**
 * Скільком варіантам кнопка запише відповідь: тим, кому бракує заповнених зараз полів; доки не вписано нічого — усім, кому
 * чогось бракує.
 */
export function answerCount(missing: ProductAnswerGroup["missing"], answers: Partial<Record<ProductAnswerField, string>>): number {
  const fields = PRODUCT_ANSWER_FIELDS.filter((f) => missing[f]);
  const answered = fields.filter((f) => (answers[f] ?? "").trim() !== "");
  return Math.max(0, ...(answered.length > 0 ? answered : fields).map((f) => missing[f]!));
}

/** Приховане поле форми: скільки порожніх полів бачив власник («hsCode:35,weightGrams:12»). */
export function encodeExpected(missing: ProductAnswerGroup["missing"]): string {
  return PRODUCT_ANSWER_FIELDS.filter((f) => missing[f])
    .map((f) => `${f}:${missing[f]}`)
    .join(",");
}

export function decodeExpected(raw: string): ProductAnswerGroup["missing"] {
  const out: ProductAnswerGroup["missing"] = {};
  for (const part of raw.split(",")) {
    const [field, n] = part.split(":");
    const known = PRODUCT_ANSWER_FIELDS.find((f) => f === field);
    if (known && /^\d{1,6}$/.test(n ?? "")) out[known] = Number(n);
  }
  return out;
}

const isFilled = (v: string | number | null | undefined) => (typeof v === "number" ? v > 0 : typeof v === "string" && v.trim() !== "");

/**
 * Поле, про яке питаємо власника: ефективного значення немає. Виняток — матеріал сталевого WHEELIE BAR, до якого правило ще
 * не дійшло: «Steel» запише воно само (у показі й у записі — та сама умова, тож записується рівно те, про що питали).
 */
export function lacksAnswer(v: AnswerVariant, field: ProductAnswerField): boolean {
  if (isFilled(v.values[field])) return false;
  return !(field === "material" && v.verdict.kind === "steel" && !v.materialFilledBefore);
}

/** Товари, у яких КОЖЕН чинний варіант — сталевий WHEELIE BAR (один сумнівний варіант → товар питається окремо). */
export function wheelieBarProductIds(variants: readonly AnswerVariant[]): Set<string> {
  const doubtful = new Set(variants.filter((v) => v.verdict.kind !== "steel").map((v) => v.productId));
  return new Set(variants.map((v) => v.productId).filter((id) => !doubtful.has(id)));
}

const CYRILLIC = /\p{Script=Cyrillic}/u;
/** Поля, які йдуть перевізнику англійською (nameEng, materialEng): кирилиця не приймається ні у відповіді, ні в підказці. */
export const isEnglishText = (value: string) => !CYRILLIC.test(value);
/** HS-код, який приймає Nova Post: 8–10 цифр (для Канади й Молдови — рівно 10; mapping.ts). */
export const NOVA_POST_HS_CODE = /^\d{8,10}$/;

/**
 * Що без ваги, коротко: у групі з кількох товарів товар, де ваги немає в жодного варіанта, названо один раз (десяток кольорів
 * з однаковою назвою товару нічого не пояснює); інакше — «товар — варіант»; в одному товарі — лише назви варіантів.
 */
function withoutWeightNames(group: readonly AnswerVariant[]): { withoutWeight: string[]; withoutWeightMore: number } {
  const several = group.some((v) => v.productId !== group[0]!.productId);
  const lacking = group.filter((v) => lacksAnswer(v, "weightGrams"));
  const names = new Map<string, { name: string; variants: number }>();
  for (const v of lacking) {
    const own = group.filter((x) => x.productId === v.productId);
    const whole = several && own.every((x) => lacksAnswer(x, "weightGrams"));
    const variant = v.variantTitle.trim();
    const name = whole || variant === "" || variant === "Default Title" ? v.productTitle : several ? `${v.productTitle} — ${variant}` : variant;
    names.set(whole ? v.productId : v.id, { name, variants: whole ? own.length : 1 });
  }
  const shown = [...names.values()].slice(0, WITHOUT_WEIGHT_LIMIT);
  return { withoutWeight: shown.map((x) => x.name), withoutWeightMore: lacking.length - shown.reduce((sum, x) => sum + x.variants, 0) };
}

function hintsOf(
  group: readonly AnswerVariant[],
  productIds: ReadonlySet<string>,
  missing: ProductAnswerGroup["missing"],
  review: Pick<ReviewProducts, "hsCodes" | "byProduct"> | null,
): ProductAnswerGroup["hints"] {
  if (!review) return {};
  // Назва товару — не митний опис (customs/invoice.ts), навіть якщо в накладній стояла саме вона.
  const names = new Set(
    group.flatMap((v) => {
      const variant = v.variantTitle.trim();
      return [v.productTitle, ...[" - ", " / ", " ", " ("].map((sep) => `${v.productTitle}${sep}${variant}${sep === " (" ? ")" : ""}`)].map(normalizeCatalogName);
    }),
  );
  const suitable: Record<ProductAnswerHintField, (value: string) => boolean> = {
    hsCode: (v) => NOVA_POST_HS_CODE.test(v),
    customsDescription: (v) => isEnglishText(v) && !names.has(normalizeCatalogName(v)),
    material: isEnglishText,
  };
  const hints: ProductAnswerGroup["hints"] = {};
  for (const field of PRODUCT_ANSWER_HINT_FIELDS) {
    if (!missing[field]) continue;
    // Написання «Steel» і «steel» — одне значення (показуємо найчастіше).
    const own = new Map<string, Map<string, number>>();
    const elsewhere = new Set<string>();
    for (const row of review.byProduct ?? []) {
      for (const { value, n } of row[field]) {
        const key = normalizeCatalogName(value);
        if (!productIds.has(row.productId)) elsewhere.add(key);
        else if (suitable[field](value)) {
          const spellings = own.get(key) ?? new Map<string, number>();
          spellings.set(value, (spellings.get(value) ?? 0) + n);
          own.set(key, spellings);
        }
      }
    }
    let list: ProductAnswerHint[] = [...own].map(([key, spellings]) => ({
      value: [...spellings].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0],
      n: [...spellings.values()].reduce((sum, n) => sum + n, 0),
      own: true,
      // Однаковий HS-код у схожих товарів — звичайна річ; однаковий опис чи матеріал у різних товарів — радше загальне значення.
      ...(field !== "hsCode" && elsewhere.has(key) ? { shared: true } : {}),
    }));
    if (list.length === 0 && field === "hsCode") list = review.hsCodes.filter((c) => NOVA_POST_HS_CODE.test(c.value)).map((c) => ({ value: c.value, n: c.n, own: false }));
    if (list.length > 0) hints[field] = list.sort((a, b) => b.n - a.n || a.value.localeCompare(b.value)).slice(0, PRODUCT_ANSWER_HINTS_LIMIT);
  }
  return hints;
}

function buildGroup(kind: ProductAnswerGroup["kind"], key: string, group: readonly AnswerVariant[], review: Pick<ReviewProducts, "hsCodes" | "byProduct"> | null): ProductAnswerGroup {
  const titles = new Map(group.map((v) => [v.productId, v.productTitle]));
  const missing: ProductAnswerGroup["missing"] = {};
  for (const field of PRODUCT_ANSWER_FIELDS) {
    const n = group.filter((v) => lacksAnswer(v, field)).length;
    if (n > 0) missing[field] = n;
  }
  // Найчастіша причина сумніву серед варіантів без матеріалу.
  const reasons = new Map<MaterialAskReason, number>();
  for (const v of group) {
    if (!lacksAnswer(v, "material") || v.verdict.kind === "other") continue;
    const reason = v.verdict.kind === "ask" ? v.verdict.reason : "cleared";
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  return {
    key,
    kind,
    titles: [...titles.values()],
    productIds: [...titles.keys()],
    variants: group.length,
    missing,
    hints: hintsOf(group, new Set(titles.keys()), missing, review),
    knownWeights: [...new Set(group.flatMap((v) => (isFilled(v.values.weightGrams) ? [v.values.weightGrams!] : [])))].sort((a, b) => a - b),
    ...withoutWeightNames(group),
    materialAsk: [...reasons].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
  };
}

/** Скільком варіантам групи бракує чогось обов'язкового (вага — необов'язкова, якщо зважують посилку). */
const requiredGaps = (g: ProductAnswerGroup) => {
  const counts = PRODUCT_ANSWER_FIELDS.filter((f) => f !== "weightGrams").map((f) => g.missing[f] ?? 0);
  return { fields: counts.filter((n) => n > 0).length, variants: counts.reduce((sum, n) => sum + n, 0) };
};

/**
 * Групи питань: усі сталеві WHEELIE BAR — одна, кожен інший товар — своя; лише там, де чогось бракує. Порядок: WHEELIE BAR,
 * далі — де більше обов'язкових полів без відповіді; сама лише вага — в кінці.
 */
export function buildProductAnswerGroups(
  variants: readonly AnswerVariant[],
  review: Pick<ReviewProducts, "hsCodes" | "byProduct"> | null,
): ProductAnswerGroup[] {
  const bars = wheelieBarProductIds(variants);
  const byProduct = new Map<string, AnswerVariant[]>();
  for (const v of variants) {
    const key = bars.has(v.productId) ? WHEELIE_BAR_GROUP : v.productId;
    byProduct.set(key, [...(byProduct.get(key) ?? []), v]);
  }
  return [...byProduct]
    .map(([key, group]) => buildGroup(key === WHEELIE_BAR_GROUP ? "wheelie_bar" : "product", key, group, review))
    .filter((g) => Object.keys(g.missing).length > 0)
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "wheelie_bar" ? -1 : 1;
      const [x, y] = [requiredGaps(a), requiredGaps(b)];
      return y.fields - x.fields || y.variants - x.variants || a.titles[0]!.localeCompare(b.titles[0]!, "uk");
    });
}

/**
 * Опис, який можна наперед показати в полі: власні рядки групи мають рівно один опис (не назву товару — її тут уже немає), і
 * він не стоїть у рядках інших товарів. Записується лише після підтвердження власника.
 */
export function prefilledDescription(group: Pick<ProductAnswerGroup, "hints">): string | null {
  const own = (group.hints.customsDescription ?? []).filter((h) => h.own);
  return own.length === 1 && !own[0]!.shared ? own[0]!.value : null;
}
