/**
 * Етап 6, крок S5d (L2, запит K2 2; docs/stage6-minor-findings.md §8.9 «R4-10, R4-17 / K2»): аркуш XLSX «Пояснення» →
 * «Стани» пояснює значення стовпця `state` САМЕ ЦЬОГО набору (uk / en), а не лише стани складників:
 * - `shipping` — кожен стан SHIPPING_EXPORT_STATES окремим рядком: `credit_only` («лише кредит», сума в
 *   `credit_only_amount`, не вартість), `not_applicable` («платить отримувач», причина `forecast_excluded_reason`), `no_rate`,
 *   `actual`, `forecast`, `missing`;
 * - інші набори — свої стани (`converted` / `no_rate` записів і витрат, `omitted` повернень…), замовлення — ще стани
 *   складників (`state_<складник>`); набір без `state` (курси) — так і сказано; стан, що трапився у файлі, але не
 *   оголошений, — теж має рядок (не мовчить);
 * - підказка набору «Доставка за накладними» (сторінка експорту й рядок «Що всередині») згадує «лише кредит» і «платить
 *   отримувач».
 * Справжні потоки для XLSX: замовлення з накладними, імпорт рахунку перевізника (нарахування, лише кредит), платник
 * Recipient від перевізника, позначка власника. Дані вигадані. PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { shipmentCostEstimates } from "~/db/schema";
import { COMPONENT_STATES, FINANCE_EXPORT_DATASET_NAMES } from "~/domain/finance";
import { DICTIONARIES, translate, type Locale } from "~/i18n";
import type { FinanceExportParams } from "~/modules/finance-reports/export-contract";
import { RETURNS_AMOUNT_CASES, SHIPPING_EXPORT_STATES } from "~/modules/finance-reports/export-datasets.server";
import { DATASET_STATES, EXPORT_STATE_CODES, explanationLines, exportFinanceDataset } from "~/modules/finance-reports/export.server";
import { recalculateOrderFinance, setOrderFinanceFlag } from "~/modules/order-finance/actions.server";
import type { RequestContext } from "~/server/types";
import type { TestEnv } from "../../helpers";
import { createShipOrder, ctxAt, importDocument, openImportEnv, type ShipOrder } from "../import/helpers";
import type { RefCarrierDocument } from "../reference/model";
import { readXlsx } from "../reports/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const CYRILLIC = /[Ѐ-ӿ]/;
const NOV = "2026-11-10";
const T_NOV = "2026-11-10T10:00:00Z";
const HANDED = `${NOV}T12:00:00Z`;
const AFTER = "2026-11-10T14:00:00Z";
const PERIOD = { from: "2026-11-01", to: "2026-11-30" };
const N = { A: "20450000000501", C: "20450000000502", R: "20450000000503", M: "20450000000504", F: "20450000000505" } as const;

const params = (dataset: FinanceExportParams["dataset"], format: FinanceExportParams["format"]): FinanceExportParams => ({
  dataset,
  format,
  period: PERIOD,
  currency: "UAH",
  separator: "comma",
  granularity: "month",
  compare: "previous",
});
const doc = (id: string, rows: RefCarrierDocument["rows"]): RefCarrierDocument => ({
  id,
  carrier: "nova_post",
  accountRef: "",
  invoiceNumber: id,
  kind: "invoice",
  sha256: id,
  invoiceDate: NOV,
  total: null,
  importedAt: "2026-11-12T09:00:00Z",
  rows,
});

let env: TestEnv;
const w = new Map<keyof typeof N, ShipOrder>();

beforeAll(async () => {
  env = await openImportEnv();
  const db = env.handle.db;
  const mk = (name: keyof typeof N, estimate: string | null) =>
    createShipOrder(db, { currency: "UAH", country: "DE", placedAt: T_NOV, handedOverAt: HANDED, waybills: [{ number: N[name], weightGrams: 1000, estimate }] });
  // A — нарахування доставки (actual); C — лише кредит; R — платник Recipient (перевізник); M — позначка власника
  // «Платить отримувач»; F — лише розрахунок перевізника (forecast).
  for (const name of ["A", "C", "R", "M", "F"] as const) w.set(name, await mk(name, "300.00"));
  await db.update(shipmentCostEstimates).set({ payer: "Recipient" }).where(eq(shipmentCostEstimates.shipmentId, w.get("R")!.shipmentIds[0]!));
  await recalculateOrderFinance(ctxAt(env, AFTER), w.get("R")!.orderId);
  await setOrderFinanceFlag(ctxAt(env, AFTER), { orderId: w.get("M")!.orderId, flag: "recipient_pays", active: true, reason: "оплата при отриманні" });
  const d = doc("L2-NOV", [
    { rowNumber: 2, number: N.A, service: "Доставка", amount: "310.00", currency: "UAH" },
    { rowNumber: 3, number: N.C, service: "Коригування", amount: "-40.00", currency: "UAH" },
  ]);
  expect((await importDocument(ctxAt(env, d.importedAt), { doc: d })).save.status).toBe("saved");
}, 240_000);
afterAll(async () => {
  await env?.close();
});

/** Рядки аркуша «Пояснення» як пари [A, B]. */
function notesOf(body: Uint8Array, locale: Locale): Array<[string, string]> {
  const book = readXlsx(body);
  const sheet = translate(locale, "financeReports.export.notes.sheet");
  expect(book.sheets.at(-1)).toBe(sheet);
  return book.rows[sheet]!.map((r) => {
    const a = r.find((c) => c.ref.startsWith("A"))?.value ?? "";
    const b = r.find((c) => c.ref.startsWith("B"))?.value ?? "";
    return [a, b] as [string, string];
  });
}
/** Стани зі стовпця `state` аркуша даних. */
function dataStates(body: Uint8Array): string[] {
  const book = readXlsx(body);
  const [header, ...rows] = book.rows[book.sheets[0]!]!;
  const ref = header!.find((c) => c.value === "state")!.ref.replace(/\d+$/, "");
  return [...new Set(rows.map((r) => r.find((c) => c.ref.replace(/\d+$/, "") === ref)?.value ?? ""))].sort();
}

describe("XLSX «Пояснення» → «Стани» of the shipping dataset (S5d, K2 REQUEST 2)", () => {
  it("uk: one explained row per shipping state — «лише кредит» (credit_only_amount), «платить отримувач» (forecast_excluded_reason), no_rate; data states ⊆ explained", async () => {
    const f = await exportFinanceDataset(ctxAt(env, "2026-11-30T12:00:00Z"), params("shipping", "xlsx"), { locale: "uk" });
    const states = dataStates(f.body as Uint8Array);
    // Сценарій справді має чотири різні стани (інакше перевірка нічого не варта).
    expect(states).toEqual(["actual", "credit_only", "forecast", "not_applicable"]);
    const notes = notesOf(f.body as Uint8Array, "uk");
    const head = notes.findIndex(([a]) => a === "Стани");
    expect(head).toBeGreaterThan(0);
    expect(notes[head]![1]).toBe("Значення стовпця state у цьому наборі (порожня клітинка суми — не 0):");
    const rows = notes.slice(head + 1, head + 1 + SHIPPING_EXPORT_STATES.length);
    expect(rows.map(([a]) => a)).toEqual([...SHIPPING_EXPORT_STATES]);
    const text = new Map(rows);
    expect(text.get("credit_only")).toMatch(/^Лише кредит: /);
    expect(text.get("credit_only")).toContain("Це не вартість відправлення: actual_cost порожня, сума кредиту — у credit_only_amount");
    expect(text.get("not_applicable")).toMatch(/^Платить отримувач: платник Recipient у розрахунку перевізника або позначка власника «Платить отримувач» \/ «Без витрат на доставку» \(причина — forecast_excluded_reason\)/);
    expect(text.get("no_rate")).toMatch(/^Немає курсу: рядок рахунку без курсу/);
    expect(text.get("actual")).toContain("лише тоді заповнено actual_cost");
    expect(text.get("forecast")).toMatch(/^≈ Прогноз: рахунку перевізника ще немає/);
    expect(text.get("missing")).toMatch(/^Немає даних: /);
    for (const s of states) expect(text.has(s), s).toBe(true);
    // Старий рядок «Стани» (лише стани складників одним рядком) більше не підміняє стани набору.
    expect(notes.some(([, b]) => b.startsWith("actual — Факт; partial — Частково"))).toBe(false);
    // «Що всередині»: підказка набору згадує нові стани.
    expect(notes.find(([a]) => a === "Що всередині")![1]).toContain("«Лише кредит» (сума кредиту окремо, не вартість) і «платить отримувач» (без прогнозу магазину) — окремі стани.");
  });

  it("en: the same rows in English, no Cyrillic anywhere on the notes sheet", async () => {
    const f = await exportFinanceDataset(ctxAt(env, "2026-11-30T12:00:00Z"), params("shipping", "xlsx"), { locale: "en" });
    const notes = notesOf(f.body as Uint8Array, "en");
    for (const [a, b] of notes) {
      expect(a, a).not.toMatch(CYRILLIC);
      expect(b, b).not.toMatch(CYRILLIC);
    }
    const head = notes.findIndex(([a]) => a === "States");
    expect(notes[head]![1]).toBe("Values of the state column in this dataset (an empty amount cell is not 0):");
    const text = new Map(notes.slice(head + 1, head + 1 + SHIPPING_EXPORT_STATES.length));
    expect([...text.keys()]).toEqual([...SHIPPING_EXPORT_STATES]);
    expect(text.get("credit_only")).toMatch(/^Credit only: .*This is not a shipment cost: actual_cost is empty, the credit is in credit_only_amount\.$/);
    expect(text.get("not_applicable")).toMatch(/^Recipient pays: payer Recipient in the carrier estimate, or the owner mark «Recipient pays» \/ «No shipping cost» \(reason in forecast_excluded_reason\)/);
    expect(text.get("no_rate")).toMatch(/^No rate: an invoice line has no rate/);
    expect(notes.find(([a]) => a === "What is inside")![1]).toContain("«Credit only» (the credit separately, not a cost) and «recipient pays» (no shop forecast) are separate states.");
  });
});

describe("explanationLines: states of every dataset (pure)", () => {
  const base = { period: PERIOD, currency: "UAH", generatedAt: new Date("2026-11-30T12:00:00Z"), truncated: false, demo: false, includesTestOrders: false };

  it("every dataset explains each of its declared states in uk and en; every state code has a generic text in both languages", () => {
    for (const code of EXPORT_STATE_CODES) {
      for (const l of ["uk", "en"] as const) expect(DICTIONARIES[l][`financeReports.export.state.${code}`], `${l} ${code}`).toBeTruthy();
      expect(DICTIONARIES.en[`financeReports.export.state.${code}`]).not.toMatch(CYRILLIC);
    }
    for (const dataset of FINANCE_EXPORT_DATASET_NAMES) {
      for (const locale of ["uk", "en"] as const) {
        const lines = explanationLines({ ...base, dataset }, locale);
        const head = lines.findIndex(([a]) => a === translate(locale, "financeReports.export.notes.states"));
        expect(head, dataset).toBeGreaterThan(0);
        const declared = DATASET_STATES[dataset];
        if (declared.length === 0) {
          expect(lines[head]![1], dataset).toBe(translate(locale, "financeReports.export.notes.statesNone"));
          continue;
        }
        const rows = lines.slice(head + 1, head + 1 + declared.length);
        expect(rows.map(([a]) => a), `${dataset} ${locale}`).toEqual([...declared]);
        for (const [code, text] of rows) {
          expect(text, `${dataset} ${code}`).not.toBe(translate(locale, "financeReports.export.notes.stateOther"));
          expect(text, `${dataset} ${code}`).not.toMatch(/^financeReports\./);
          if (locale === "en") expect(text).not.toMatch(CYRILLIC);
        }
      }
    }
  });

  it("dataset-specific states: entries/expenses converted + no_rate; returns omitted with the case limit; orders add the component states line; fx_rates has no state column", () => {
    const uk = (dataset: FinanceExportParams["dataset"], extra: { presentStates?: string[] } = {}) => new Map(explanationLines({ ...base, dataset, ...extra }, "uk"));
    expect(uk("entries").get("converted")).toMatch(/^Сконвертовано: /);
    expect(uk("entries").get("no_rate")).toMatch(/^Немає курсу: суму не сконвертовано/);
    expect(uk("expenses").get("no_rate")).toBe(uk("entries").get("no_rate"));
    expect(uk("returns").get("omitted")).toBe(`Суми не пораховано: у файлі понад ${RETURNS_AMOUNT_CASES} випадків — для решти лише коди й дати, без сум (не 0).`);
    // Загальне not_applicable (замовлення) ≠ «платить отримувач» доставки.
    expect(uk("orders").get("not_applicable")).toMatch(/^Не застосовується: /);
    expect(uk("orders").get("Стани складників (стовпці state_…)")).toBe(COMPONENT_STATES.map((s) => `${s} — ${translate("uk", `finance.state.${s}`)}`).join("; "));
    expect(uk("shipping").has("Стани складників (стовпці state_…)")).toBe(false);
    expect(uk("fx_rates").get("Стани")).toBe("У цьому наборі немає стовпця state; відсутнє значення — порожня клітинка, не 0.");
    // Книга для бухгалтерії: стани P&L і записів / витрат.
    expect([...uk("accounting").keys()]).toEqual(expect.arrayContaining(["actual", "partial", "forecast", "missing", "converted", "no_rate"]));
    // Стан, якого немає в оголошених, але він є у файлі, — теж пояснено (тут — знайомий код і невідомий).
    const extra = uk("products", { presentStates: ["actual", "missing", "something_new"] });
    expect(extra.get("missing")).toBe("Немає даних: значення порожнє (не 0).");
    expect(extra.get("something_new")).toBe("Інший код стану цього набору; опис — у docs/finance-readiness.md.");
  });
});
