/**
 * Правило власника (28.12.2026): «Усі наші WHEELIE BAR — зі сталі; інші товари — уточнювати окремо».
 * Чиста функція: чи варіант — САМ WHEELIE BAR (steel), чи лише схожий за назвою (ask — запитати власника), чи інший товар.
 *
 * НІКОЛИ не вгадувати: будь-який сумнів (аксесуар, запчастина, набір, мерч, інший матеріал, незнайоме слово перед назвою,
 * розмір одягу, надто мала вага чи ціна) → ask. Помилково «запитати» — дешево (масова кнопка «Матеріал» на сторінці
 * «Товари»), помилково задекларувати сталь — ні.
 */
import { normalizeCatalogName } from "~/lib/catalog-name";

export const WHEELIE_BAR_MATERIAL = "Steel";
/** Легше за це (відома вага) — не сталевий WHEELIE BAR. Лише для відмови: вага з правила ніде не записується. */
export const WHEELIE_BAR_MIN_GRAMS = 500;
/** Відома вага від 1 кг: «M» / «L» у назві варіанта — розмір виробу, а не одягу. */
export const WHEELIE_BAR_SIZE_OK_GRAMS = 1000;
/** Дешевше за половину звичайної ціни WHEELIE BAR — радше аксесуар (лише для відмови). */
export const WHEELIE_BAR_MIN_PRICE_RATIO = 0.5;

export const WHEELIE_BAR_ASK_REASONS = [
  "accessory",
  "merchandise",
  "bundle",
  "other_material",
  "prefix",
  "twice",
  "variant_name",
  "local_name",
  "handle",
  "size",
  "light",
  "cheap",
] as const;
export type WheelieBarAskReason = (typeof WHEELIE_BAR_ASK_REASONS)[number];
export type WheelieBarVerdict = { kind: "steel" } | { kind: "ask"; reason: WheelieBarAskReason; word: string | null } | { kind: "other" };

export interface WheelieBarInput {
  productTitle: string;
  variantTitle?: string | null;
  handle?: string | null;
  /** Тип товару Shopify (якщо колись синхронізуватиметься): лише для відмови. */
  productType?: string | null;
  weightGrams?: number | null;
}

const INVISIBLE = /[\u00AD\u200B-\u200F\u2060\uFEFF]/g;
/**
 * Кириличні літери, схожі на латинські, — лише в словах, де є латинська літера («WНEELIE»). Цього досить: у W, L і R
 * немає кириличних двійників, тож обидва слова назви завжди мають латинську літеру.
 */
const LOOKALIKES: Readonly<Record<string, string>> = {
  а: "a", в: "b", с: "c", е: "e", ё: "e", н: "h", і: "i", ї: "i", ј: "j", к: "k", м: "m", о: "o", р: "p", ѕ: "s", т: "t", у: "y", х: "x", ԝ: "w",
};

/** Назва для порівняння: регістр, пробіли, тире, невидимі символи, ®/™, кирилиця всередині латинських слів. */
export function foldTitle(value: string): string {
  return normalizeCatalogName(value.replace(INVISIBLE, "").replace(/[®©™]/g, " "))
    .split(" ")
    .map((word) => (/[a-z]/.test(word) ? [...word].map((c) => LOOKALIKES[c] ?? c).join("") : word))
    .join(" ");
}

/** WHEELIE BAR, WHEELIE-BAR, Wheeliebar, WHEELY BAR, WHEELIE BARS; не «wheelie handlebar» і не «wheel bar». */
const NAME = /(?<![\p{L}\p{N}])wheel(?:ie|y|ies)[\s\-_./]*bars?(?![\p{L}\p{N}])/gu;
/** Українське / російське написання й транслітерація: лише запитання. */
const LOCAL_NAME = /(?<![\p{L}\p{N}])(?:анти[\s-]*)?(?:в[иі]л{1,2}[иі]|уіл[иі]|веел[иі]е?|вгеел[иі]е)[\s\-_./]*бар/u;
const BRAND = "one[\\s\\-_]*tunne";
const BRAND_WORDS = new RegExp(`(?<![\\p{L}\\p{N}])${BRAND}(?![\\p{L}\\p{N}])`, "gu");
/** Спільна модель перед назвою: «Ім'я × ONE TUNNE» або «ONE TUNNE × Ім'я». */
const COLLAB = new RegExp(`^(?:(?:[\\p{L}\\p{N}.&'-]+\\s+){1,4}[x×]\\s*${BRAND}|${BRAND}\\s*[x×](?:\\s+[\\p{L}\\p{N}.&'-]+){1,4})(?![\\p{L}\\p{N}])`, "u");
/** Слова, які можуть стояти перед назвою, не змінюючи змісту; будь-яке інше → запитання. */
const NEUTRAL_PREFIX: ReadonlySet<string> = new Set([
  ..."the new steel adjustable universal reinforced foldable folding original limited edition stunt pro".split(" "),
  ..."новий нова сталевий регульований універсальний посилений складний оригінальний вілі-бар вілібар".split(" "),
]);
/** Назви моделей, у яких є «заборонене» слово. */
const SAFE_PHRASES = /(?<![\p{L}\p{N}])light bee(?![\p{L}\p{N}])/gu;

/** Цілі слова; «*» — будь-яке закінчення. Збіг у назві товару, варіанта чи типі товару → запитання. */
const VETO: Readonly<Record<"accessory" | "merchandise" | "bundle" | "other_material", string>> = {
  accessory:
    "helmet* шолом* footpeg* fastener* rod rods tube tubes axis axes install* shipping delivery deposit upgrade* roller* wheel wheels castor* caster* bearing* bushing* bolt* nut nuts screw* washer* spacer* axle* spring* damper* shock* pad pads puck* slider* skid* foot feet plug* insert* plate* bracket* mount* clamp* adapter* adaptor* extension* extender* hinge* strap* cover* case cases bag bags box boxes sleeve* protector* protection guard* fender* tape* paint* spray* tool* wrench* key keys hardware spare* part parts replacement* repair* service* accessor* light lights led camera* gps sensor* seat* peg pegs footrest* stand stands holder* hook* rack* ramp* mat mats grip* tip tips end ends " +
    "ролик* колес* коліс* коліщ* підшипник* подшипник* втулк* болт* гайк* гвинт* шайб* вісь осі пружин* демпфер* амортизатор* накладк* кріплен* креплен* кронштейн* хомут* адаптер* перехідник* подовжувач* чохол* чохл* чехол* коробк* бокс* сумк* захист* стрічк* фарб* інструмент* ключ* запчаст* заміна ремонт* аксесуар* ліхтар* підставк* тримач* для",
  merchandise:
    "sticker* decal* patch patches tee tees tshirt* t-shirt* shirt* hoodie* hoody sweatshirt* crewneck longsleeve* jersey* cap caps hat hats beanie* snapback* sock socks glove* jacket* apparel merch* wear clothing mug* cup cups bottle* poster* print* flag* banner* lanyard* keychain* keyring* badge* pin pins book* ebook* guide* manual* course* lesson* video* ticket* membership* gift* voucher* certificate* toy toys " +
    "наліп* стікер* наклей* футболк* худі світшот* кепк* шапк* шкарпет* рукавич* куртк* мерч* одяг* брелок* брелк* постер* плакат* чашк* прапор* сертифікат* подарунк* подарок* іграш* книг* курс урок* квит*",
  bundle: "kit kits set sets bundle* pack packs combo* package* with incl including набір* набор* комплект* разом",
  other_material:
    "polymer* 6061 al6061 7075 al7075 aluminium aluminum alu alloy* titanium carbon plastic* abs pla petg 3d nylon* polyamide* rubber* silicone* wood* brass copper magnesium алюмін* алюмин* титан* карбон* вуглец* вуглепласт* пластик* гум* резин* нейлон* силікон* дерев* латун* мідн*",
};
const VETO_LISTS = Object.entries(VETO).map(([reason, words]) => ({ reason: reason as keyof typeof VETO, words: words.split(/\s+/) }));

function vetoWord(text: string): { reason: WheelieBarAskReason; word: string } | null {
  const parts = text.replace(SAFE_PHRASES, " ").split(/[^\p{L}\p{N}'-]+/u).filter(Boolean);
  const words = [...parts, ...parts.flatMap((w) => (w.includes("-") ? w.split("-").filter(Boolean) : []))];
  for (const { reason, words: list } of VETO_LISTS) {
    for (const w of words) if (list.some((e) => (e.endsWith("*") ? w.startsWith(e.slice(0, -1)) : w === e))) return { reason, word: w };
  }
  return null;
}

/** «WHEELIE BAR для Ninebot» — звичайна назва виробу: саме слово «для» після назви не відмова (перед назвою — відмова). */
const withoutFor = (text: string) => text.replace(/(^|\s)для(?=\s)/gu, " ");
const PLUS_ITEM = /(?:^|\s)\+\s*\p{L}/u;
const CLOTHING_SIZE = /^(?:xxs|xs|s|m|l|xl|xxl|xxxl|[2-5]xl)$/u;
const ask = (reason: WheelieBarAskReason, word: string | null = null): WheelieBarVerdict => ({ kind: "ask", reason, word });

export function classifyWheelieBar(input: WheelieBarInput): WheelieBarVerdict {
  const title = foldTitle(input.productTitle);
  const variantRaw = foldTitle(input.variantTitle ?? "");
  const variant = variantRaw === "default title" ? "" : variantRaw;
  const names = [...title.matchAll(NAME)];
  if (names.length === 0) {
    if (LOCAL_NAME.test(title)) return ask("local_name");
    if ([...variant.matchAll(NAME)].length > 0 || LOCAL_NAME.test(variant)) return ask("variant_name");
    if (/wheelie-?bar/.test(foldTitle(input.handle ?? ""))) return ask("handle");
    return { kind: "other" };
  }
  if (names.length > 1) return ask("twice");
  const name = names[0]!;
  const before = title.slice(0, name.index).trim();
  const after = title.slice(name.index + name[0].length).trim();

  const beforeVeto = vetoWord(before) ?? (/(?:^|\s)for$/.test(before) ? { reason: "accessory" as const, word: "for" } : null);
  if (beforeVeto) return ask(beforeVeto.reason, beforeVeto.word);
  const collab = COLLAB.exec(before);
  const rest = (collab ? before.slice(collab[0].length) : before.replace(BRAND_WORDS, " "))
    .replace(/[^\p{L}\p{N}-]+/gu, " ")
    .replace(/(^|\s)-+(?=\s|$)/g, " ")
    .trim();
  if (rest && !rest.split(/\s+/).every((w) => NEUTRAL_PREFIX.has(w))) return ask("prefix", rest.slice(0, 60));

  if (PLUS_ITEM.test(after) || PLUS_ITEM.test(variant)) return ask("bundle", "+");
  for (const text of [after, variant.replace(NAME, " "), foldTitle(input.productType ?? "").replace(NAME, " ")]) {
    const veto = vetoWord(withoutFor(text));
    if (veto) return ask(veto.reason, veto.word);
  }
  const grams = typeof input.weightGrams === "number" && input.weightGrams > 0 ? input.weightGrams : null;
  if (grams !== null && grams < WHEELIE_BAR_MIN_GRAMS) return ask("light", String(grams));
  const size = variant.split("/").map((p) => p.trim().replace(/^(?:size|розмір)\s+/u, "")).find((p) => CLOTHING_SIZE.test(p));
  if (size && (grams === null || grams < WHEELIE_BAR_SIZE_OK_GRAMS)) return ask("size", size);
  return { kind: "steel" };
}

/** Другий прохід по всьому каталогу: «steel», значно дешевший за звичайний WHEELIE BAR (медіана ≥ 3 цін), → запитання. */
export function applyPriceGuard<T extends { verdict: WheelieBarVerdict; price: string | number | null }>(rows: readonly T[]): T[] {
  const priceOf = (r: T) => {
    const n = Number(r.price);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const prices = rows.flatMap((r) => (r.verdict.kind === "steel" ? (priceOf(r) ?? []) : [])).sort((a, b) => a - b);
  if (prices.length < 3) return [...rows];
  const median = prices[Math.floor(prices.length / 2)]!;
  return rows.map((r) => {
    const p = priceOf(r);
    return r.verdict.kind === "steel" && p !== null && p < median * WHEELIE_BAR_MIN_PRICE_RATIO ? { ...r, verdict: ask("cheap", String(r.price)) } : r;
  });
}
