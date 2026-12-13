/**
 * Довідники Nova Post API v1.0 (лише читання, без мережі в цьому файлі): населені пункти (GET /settlements) і
 * відділення (GET /divisions). Документація: api-portal.novapost.com/methods/methods/dictionaries.
 *
 * Навіщо: у накладну відділення відправника передається як `sender.divisionId` = `items[].id` довідника — так радить
 * Nova Post («Change in the semantics of the externalId field…»: зберігати `items[].id` як ідентифікатор відділення).
 * Текст «Відділення №5» не є ні id, ні номером відділення, тому власник вибирає відділення зі списку.
 *
 * Розбір відповіді — обережний: поля, яких немає або які мають інший тип, пропускаються (рядок без id — відкидається).
 */

export interface NovaPostSettlement {
  id: number;
  name: string;
  /** «Район, область» — для розрізнення однойменних населених пунктів. */
  region: string | null;
  countryCode: string | null;
}

export interface NovaPostDivision {
  id: number;
  /** Номер відділення з довідника (рядок як є; для накладної використовуємо id). */
  number: string;
  name: string;
  address: string;
  settlementId: number | null;
  settlement: string;
  countryCode: string;
  /** PostBranch | CargoBranch | Postomat | PUDO (як повернув довідник). */
  category: string;
  status: string;
  /** Максимальна вага одного місця при відправленні, г (maxWeightPlaceSender). */
  maxWeightGrams: number | null;
}

export interface DivisionPage {
  items: NovaPostDivision[];
  lastPage: number | null;
}

/** Мінімальна довжина пошукового запиту населеного пункту (менше — забагато збігів). */
export const SETTLEMENT_QUERY_MIN = 2;
export const SETTLEMENT_QUERY_MAX = 60;
/** Скільки населених пунктів показувати у виборі. */
export const SETTLEMENT_RESULTS_LIMIT = 20;
/** Розмір сторінки й максимум сторінок при читанні відділень одного населеного пункту. */
export const DIVISIONS_PAGE_SIZE = 50;
export const DIVISIONS_MAX_PAGES = 10;
/** Категорії, з яких відправляють посилки працівники (поштомати й пункти PUDO — не для щоденного відправлення). */
export const SENDER_DIVISION_CATEGORIES = ["PostBranch", "CargoBranch"] as const;

const str = (v: unknown, max = 255): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const items = (body: unknown): unknown[] => {
  const o = obj(body);
  return o && Array.isArray(o.items) ? o.items : [];
};

/** Нормалізований запит пошуку населеного пункту або null (закороткий / задовгий / порожній). */
export function normalizeSettlementQuery(raw: string): string | null {
  const q = raw.replace(/\s+/g, " ").trim();
  if ([...q].length < SETTLEMENT_QUERY_MIN || [...q].length > SETTLEMENT_QUERY_MAX) return null;
  return q;
}

function regionLabel(region: unknown): string | null {
  const r = obj(region);
  if (!r) return null;
  const district = str(r.name, 120);
  const parent = str(obj(r.parent)?.name, 120);
  const parts = [district, parent].filter((p) => p !== "" && p !== undefined);
  return parts.length > 0 ? [...new Set(parts)].join(", ") : null;
}

/** GET /settlements → населені пункти країни (рядки іншої країни, без id чи назви — відкидаються). */
export function parseSettlements(body: unknown, countryCode: string): NovaPostSettlement[] {
  const want = countryCode.trim().toUpperCase();
  const out: NovaPostSettlement[] = [];
  const seen = new Set<number>();
  for (const raw of items(body)) {
    const it = obj(raw);
    if (!it) continue;
    const id = int(it.id);
    const name = str(it.name, 160);
    if (id === null || !name || seen.has(id)) continue;
    const code = str(obj(it.country)?.code, 8).toUpperCase() || null;
    if (code && want && code !== want) continue;
    if (it.prohibitedSending === true) continue;
    seen.add(id);
    out.push({ id, name, region: regionLabel(it.region), countryCode: code });
    if (out.length >= SETTLEMENT_RESULTS_LIMIT) break;
  }
  return out;
}

function divisionAddress(it: Record<string, unknown>): string {
  const direct = str(it.address);
  if (direct) return direct;
  const full = obj(it.fullAddress);
  if (!full) return "";
  return [str(full.street, 100), str(full.building, 100)].filter(Boolean).join(", ");
}

/** GET /divisions → відділення (без id — відкидаються; видалені й з забороною відправлення — теж). */
export function parseDivisions(body: unknown): DivisionPage {
  const o = obj(body);
  const lastPage = o ? int(o.last_page) : null;
  const out: NovaPostDivision[] = [];
  for (const raw of items(body)) {
    const it = obj(raw);
    if (!it) continue;
    const id = int(it.id);
    if (id === null) continue;
    if (it.deletedAt !== null && it.deletedAt !== undefined && it.deletedAt !== "") continue;
    if (it.prohibitedSending === true) continue;
    const settlement = obj(it.settlement);
    const maxWeight = int(it.maxWeightPlaceSender);
    out.push({
      id,
      number: str(it.number, 64),
      name: str(it.shortName) || str(it.name),
      address: divisionAddress(it),
      settlementId: settlement ? int(settlement.id) : null,
      settlement: settlement ? str(settlement.name, 160) : "",
      countryCode: str(it.countryCode, 2).toUpperCase(),
      category: str(it.divisionCategory, 32),
      status: str(it.status, 32),
      maxWeightGrams: maxWeight,
    });
  }
  return { items: out, lastPage };
}

/** Відділення для показу: спершу за номером (числовим), потім за назвою. */
export function sortDivisions(list: readonly NovaPostDivision[]): NovaPostDivision[] {
  // «Відділення №5 …» у назві; інакше — остання група цифр номера ("32521/1" → 1).
  const num = (d: NovaPostDivision) => {
    const byName = /№\s*(\d+)/.exec(d.name);
    if (byName) return Number(byName[1]);
    const byNumber = /(\d+)\s*$/.exec(d.number);
    return byNumber ? Number(byNumber[1]) : Number.MAX_SAFE_INTEGER;
  };
  return [...list].sort((a, b) => num(a) - num(b) || a.name.localeCompare(b.name, "uk"));
}

// --- Демо: ВИГАДАНИЙ довідник (жодних справжніх відділень; демо не звертається до Nova Post) ---

export const DEMO_SETTLEMENTS: readonly NovaPostSettlement[] = [
  { id: 900001, name: "Демо-місто", region: "Демо-район, Демо-область", countryCode: "UA" },
  { id: 900002, name: "Тестове містечко", region: "Тестовий район, Демо-область", countryCode: "UA" },
];

export const DEMO_DIVISIONS: readonly NovaPostDivision[] = [
  {
    id: 990001,
    number: "90001/1",
    name: "Демо-відділення №1 (до 30 кг)",
    address: "вул. Вигадана, 1",
    settlementId: 900001,
    settlement: "Демо-місто",
    countryCode: "UA",
    category: "PostBranch",
    status: "Working",
    maxWeightGrams: 30000,
  },
  {
    id: 990002,
    number: "90001/2",
    name: "Демо-відділення №2 (вантажне)",
    address: "просп. Тестовий, 20",
    settlementId: 900001,
    settlement: "Демо-місто",
    countryCode: "UA",
    category: "CargoBranch",
    status: "Working",
    maxWeightGrams: 1000000,
  },
  {
    id: 990003,
    number: "90002/1",
    name: "Демо-відділення №1 (до 10 кг)",
    address: "вул. Прикладна, 5",
    settlementId: 900002,
    settlement: "Тестове містечко",
    countryCode: "UA",
    category: "PostBranch",
    status: "Working",
    maxWeightGrams: 10000,
  },
];

/** Демо-пошук: вигадані населені пункти, що містять запит (порожній збіг — увесь вигаданий список). */
export function demoSettlements(query: string): NovaPostSettlement[] {
  const q = query.toLocaleLowerCase("uk");
  const hits = DEMO_SETTLEMENTS.filter((s) => s.name.toLocaleLowerCase("uk").includes(q));
  return [...(hits.length > 0 ? hits : DEMO_SETTLEMENTS)];
}

export function demoDivisions(settlementId: number): NovaPostDivision[] {
  return DEMO_DIVISIONS.filter((d) => d.settlementId === settlementId);
}
