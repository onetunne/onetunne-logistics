/**
 * Яку частину списку накладних кабінету прочитано (readCabinetWindow): порядок GET /shipments не документовано, тому
 * перевіряється і зростання, і спадання, і «перемішаний» список. Головне правило: «прочитано від дати X» — лише коли справді
 * нічого не пропущено, бо від цього залежить дозвіл створити накладну. Накладні вигадані.
 */
import { describe, expect, it } from "vitest";
import { readListedShipment, type ListedShipment } from "~/integrations/carriers/nova-post/shipment-list";
import { cabinetCovers } from "~/modules/carrier-review/cabinet-state.server";
import { readCabinetWindow, type CabinetPage } from "~/modules/carrier-review/waybill-match.server";

const NOW = Date.UTC(2026, 11, 28, 12);
const HOUR = 3_600_000;
const shipment = (i: number, createdAt: string | null): ListedShipment => readListedShipment({ id: `u${i}`, number: `2045${String(i).padStart(10, "0")}`, createdAt })!;
/** n накладних, найновіша — щойно, кожна попередня на `step` годин старша. */
const list = (n: number, step = 2.4) => Array.from({ length: n }, (_, i) => shipment(i, new Date(NOW - (n - 1 - i) * step * HOUR).toISOString()));
const shuffle = (items: readonly ListedShipment[]) => {
  const x = [...items];
  let s = 7;
  for (let i = x.length - 1; i > 0; i--) {
    s = (s * 1_103_515_245 + 12_345) % 2 ** 31;
    const j = s % (i + 1);
    [x[i], x[j]] = [x[j]!, x[i]!];
  }
  return x;
};
/** API зі списком, поділеним на сторінки; failing — сторінки, які не відповіли. */
function api(items: readonly ListedShipment[], opts: { pageSize?: number; failing?: number[]; counter?: boolean } = {}) {
  const size = opts.pageSize ?? 100;
  const calls: number[] = [];
  const fetchPage = async (page: number): Promise<CabinetPage | null> => {
    calls.push(page);
    if (opts.failing?.includes(page)) return null;
    return { items: items.slice((page - 1) * size, page * size), lastPage: opts.counter === false ? null : Math.max(1, Math.ceil(items.length / size)) };
  };
  return { calls, fetchPage };
}
const DAYS_14 = new Date(NOW - 14 * 24 * HOUR);
const read = (a: ReturnType<typeof api>, since = DAYS_14, maxPages = 5) => readCabinetWindow(a.fetchPage, { since, pageSize: 100, maxPages });
/** Накладні від дати, які читання пропустило. */
const missed = (all: readonly ListedShipment[], got: readonly ListedShipment[], since: Date) => {
  const ids = new Set(got.map((s) => s.id));
  return all.filter((s) => Date.parse(s.createdAt!) >= since.getTime() && !ids.has(s.id)).length;
};

/** Як у справжньому кабінеті: від найновішої, але сусідні накладні переставлено в межах `hours`; last_page — порожня. */
const nearlyDesc = (n: number, hours: number, step = 2.4) =>
  list(n, step)
    .map((s, i) => ({ s, key: Date.parse(s.createdAt!) + (((i * 7919) % 101) / 101) * hours * HOUR }))
    .sort((a, b) => b.key - a.key)
    .map((x) => x.s);

describe("майже впорядкований список (справжній кабінет)", () => {
  it("зсув у кілька годин: покриття доведено із запасом, і в ньому нічого не пропущено", async () => {
    const items = nearlyDesc(2100, 12);
    const w = await read({ ...api(items), fetchPage: async (p) => (p === 22 ? { items: [], lastPage: null, total: 0 } : { ...(await api(items).fetchPage(p))!, lastPage: 22, total: 2124 }) }, new Date(0));
    expect(w.complete).toBe(false);
    expect(w.coveredSince).not.toBeNull();
    expect(missed(items, w.items, new Date(w.coveredSince!))).toBe(0);
    // Запас: заявлена дата новіша за найстарішу прочитану щонайменше на 3 доби.
    expect(Date.parse(w.coveredSince!) - Math.min(...w.items.map((i) => Date.parse(i.createdAt!)))).toBeGreaterThanOrEqual(3 * 24 * HOUR);
  });

  it("великий безлад або накладна без дати — покриття не стверджується", async () => {
    expect((await read(api(nearlyDesc(2100, 24 * 20)), new Date(0))).coveredSince).toBeNull();
    const undated = nearlyDesc(2100, 12).map((s, i) => (i === 150 ? shipment(150, null) : s));
    expect((await read(api(undated), new Date(0))).coveredSince).toBeNull();
  });
});

describe("вікно кабінету", () => {
  it.each([
    [98, 1],
    [100, 1],
    [101, 2],
    [250, 3],
  ])("%i накладних — прочитано весь список за %i запит(и), за будь-якого порядку", async (total, requests) => {
    for (const items of [list(total), list(total).reverse(), shuffle(list(total))]) {
      const a = api(items);
      const w = await read(a);
      expect(w).toMatchObject({ complete: true, coveredSince: null });
      expect(w.items).toHaveLength(total);
      expect(a.calls).toHaveLength(requests);
      expect([...w.pages].sort()).toEqual(Array.from({ length: requests }, (_, i) => i + 1));
    }
  });

  it("980 накладних: впорядкований список — 3 запити, вікно покрито повністю; перемішаний — покриття не стверджується", async () => {
    for (const items of [list(980), list(980).reverse()]) {
      const a = api(items);
      const w = await read(a);
      expect(a.calls).toHaveLength(3);
      expect(w.complete).toBe(false);
      expect(Date.parse(w.coveredSince!)).toBeLessThanOrEqual(DAYS_14.getTime());
      expect(missed(items, w.items, new Date(w.coveredSince!))).toBe(0);
    }
    const items = shuffle(list(980));
    const w = await read(api(items));
    expect(w).toMatchObject({ complete: false, coveredSince: null });
    expect(w.pages).toHaveLength(5);
    expect(missed(items, w.items, DAYS_14)).toBeGreaterThan(0); // тож стверджувати покриття й не можна
  });

  it("межа сторінок: покрито рівно те, що прочитано", async () => {
    // 980 накладних по одній на добу: за 5 сторінок 120 днів не досягти — покрито найновіші 400 з повних сторінок.
    for (const [items, first] of [[list(980, 24), 1], [list(980, 24).reverse(), 1]] as const) {
      const a = api(items);
      const w = await read(a, new Date(NOW - 980 * 24 * HOUR));
      expect(a.calls).toHaveLength(5);
      expect(a.calls[0]).toBe(first);
      expect(w.complete).toBe(false);
      const since = new Date(w.coveredSince!);
      expect(missed(items, w.items, since)).toBe(0);
      // …і не менше, ніж справді прочитано: на мілісекунду раніше вже є непрочитана або межова накладна.
      expect(w.items.some((s) => Date.parse(s.createdAt!) === since.getTime() - 1)).toBe(true);
    }
  });

  it("сторінка не відповіла: прочитане лишається, а покриття — лише до неї", async () => {
    const desc = list(450).reverse();
    const failed = await read(api(desc, { failing: [3] }), new Date(0));
    expect(failed).toMatchObject({ complete: false, pages: [1, 5, 2] });
    expect(failed.items).toHaveLength(250);
    expect(missed(desc, failed.items, new Date(failed.coveredSince!))).toBe(0);
    // Остання сторінка потрібна, щоб дізнатися порядок: без неї покриття невідоме.
    expect(await read(api(desc, { failing: [5] }), new Date(0))).toMatchObject({ complete: false, coveredSince: null, pages: [1] });
    expect(await read(api(desc, { failing: [1] }), new Date(0))).toEqual({ items: [], pages: [], complete: false, coveredSince: null });
  });

  it("немає лічильника сторінок: лише неповна сторінка означає «це весь список»", async () => {
    expect(await read(api(list(60), { counter: false }))).toMatchObject({ complete: true });
    expect(await read(api(list(250), { counter: false }))).toMatchObject({ complete: false, coveredSince: null, pages: [1] });
  });

  it("накладна без дати або однакові дати на межі: зайвого не стверджується", async () => {
    const undated = list(980).reverse();
    undated[120] = shipment(9999, null);
    expect(await read(api(undated))).toMatchObject({ complete: false, coveredSince: null });
    expect(await read(api(list(300).map((_, i) => shipment(i, null))), DAYS_14)).toMatchObject({ complete: true, coveredSince: null });
    // Накладні 95…204 створено тієї самої миті: частина з них — на непрочитаній сторінці.
    const same = list(980).reverse();
    for (let i = 95; i < 205; i++) same[i] = shipment(5000 + i, same[95]!.createdAt);
    const w = await read(api(same), new Date(NOW - 6 * 24 * HOUR));
    expect(w.complete).toBe(false);
    expect(missed(same, w.items, new Date(w.coveredSince!))).toBe(0);
  });

  it("та сама накладна на двох сторінках (список зсунувся між запитами) рахується один раз", async () => {
    const items = list(150);
    const w = await readCabinetWindow(async (page) => ({ items: page === 1 ? items.slice(0, 100) : items.slice(99), lastPage: 2 }), { since: DAYS_14, pageSize: 100, maxPages: 5 });
    expect(w.items).toHaveLength(150);
  });
});

describe("чи покриває прочитане замовлення", () => {
  it("весь список — так; інакше — лише замовлення, новіші за межу щонайменше на добу", () => {
    const placed = new Date("2026-12-10T12:00:00Z");
    expect(cabinetCovers({ complete: true, coveredSince: null }, placed)).toBe(true);
    expect(cabinetCovers({ complete: false, coveredSince: null }, placed)).toBe(false);
    expect(cabinetCovers({ complete: false, coveredSince: "2026-12-09T12:00:00.000Z" }, placed)).toBe(true);
    // Накладна може бути датована до доби раніше за замовлення (часові пояси) — такої могли не прочитати.
    expect(cabinetCovers({ complete: false, coveredSince: "2026-12-09T12:00:00.001Z" }, placed)).toBe(false);
  });
});
