/**
 * Етап 6 (виправлення після раунду 3 — правила 3 і 10 CI2-fix2 §B): ЧИСТЕ правило «вартість доставки НАКЛАДНОЇ відома» і
 * «які накладні замовлення покриває сума періоду перевізника» (docs/stage6-design.md §7.1, §10.3, §2.6) — ЄДИНЕ джерело
 * і для складника «Доставка» замовлення (WP4, sync.server.ts), і для кандидатів, ваг і «частка застаріла» суми періоду
 * перевізника (WP6, expenses/allocation.server.ts). Так кожна накладна рахується РІВНО ОДИН раз: рядок рахунку, частка
 * суми періоду її перевізника або прогноз (лише доки не покрито).
 *
 * - Одиниця — накладна (§7.1): діюче відправлення застосунку (`shipments.status = created`) або зовнішній номер
 *   (`order_external_waybills`), ключ `shipment:<id>` / `external:<id>`.
 * - Накладна ОПЛАЧЕНА рахунком (`isWaybillCostFact`), коли їй зіставлено (matched / manual) рядок нарахування доставки
 *   ДІЮЧОГО документа, що ПРОВОДИТЬ (§7.3), — не мито (`duties_paid`), не зворотна доставка / переадресація (R2), не
 *   кредит, сума > 0 (рядок 0,00 — не відома вартість, а можливо лише службовий рядок), валюта, що проводиться. Рядок
 *   без накладної (зберігання, «прийняти як витрату замовлення» скасованої накладної) — окрема витрата замовлення: діючу
 *   накладну він не оплачує.
 * - Платник Recipient у розрахунку перевізника — накладна без витрат магазину (не прогноз і не частка).
 * - Сума періоду перевізника X покриває НЕОПЛАЧЕНІ накладні перевізника X замовлення (`periodSumWaybills`), за які
 *   платить магазин, — лише якщо складник доставки замовлення взагалі обліковується: без позначки власника «Платить
 *   отримувач» / «Без витрат на доставку» і з хоч однією позицією, що потребує доставки (правило 10). Порожній список —
 *   замовлення НЕ кандидат суми (і з вагами за виручкою).
 * - Частка поточної версії суми чинна, лише поки покритий нею набір накладних не змінився (`waybillCoverKey` —
 *   впорядкований перелік ключів; WP6 вбудовує його в детермінований id рядка частки): рахунок на одну з накладних,
 *   анулювання рядка, нова / скасована накладна → частка застаріла (stale_share) → перерахунок.
 */
import { isSupportedCurrency, toMinor } from "~/lib/decimal";
import { shippingOverrideOf, type OrderOverrides } from "./overrides";

/** Типи нарахувань, що НЕ є вартістю доставки накладної (мито — складник duties_paid; R2-події; кредит). */
export const NON_DELIVERY_CHARGE_TYPES = ["customs_duty", "return_delivery", "redirect", "credit"] as const;

/** Рядок рахунку перевізника, зіставлений із замовленням (будь-якого документа). */
export interface WaybillCostLine {
  /** `shipment:<id>` / `external:<id>`; null — рядок без накладної. */
  waybillKey: string | null;
  /** Рядок ДІЮЧОГО документа, що ПРОВОДИТЬ, зіставлений (matched / manual) — §7.3. */
  active: boolean;
  chargeType: string;
  amount: string;
  currency: string;
}

/** Рядок, що робить вартість доставки своєї накладної відомою (див. вгорі файла). */
export function isWaybillCostFact(l: WaybillCostLine): boolean {
  if (!l.active || !l.waybillKey) return false;
  if ((NON_DELIVERY_CHARGE_TYPES as readonly string[]).includes(l.chargeType)) return false;
  if (!isSupportedCurrency(l.currency)) return false;
  return toMinor(l.amount) > 0n;
}

/** Ключі накладних, вартість доставки яких відома з рахунку. */
export function invoicedWaybillKeys(lines: readonly WaybillCostLine[]): Set<string> {
  const out = new Set<string>();
  for (const l of lines) if (isWaybillCostFact(l)) out.add(l.waybillKey!);
  return out;
}

/** Платник Recipient у розрахунку перевізника (оцінка відправлення, §7.1). */
export function isRecipientPayer(payer: string | null | undefined): boolean {
  return Boolean(payer && /^recipient$/i.test(payer));
}

export interface CoverageWaybill {
  key: string;
  carrierCode: string | null;
  payerRecipient: boolean;
}

/** Хоч одна позиція потребує доставки (`requires_shipping ≠ false`; без позицій — потребує). */
export function needsShipping(lines: ReadonlyArray<{ requiresShipping: boolean | null }>): boolean {
  return lines.length === 0 || lines.some((l) => l.requiresShipping !== false);
}

/** Неоплачені накладні, за які платить магазин (не Recipient), у порядку списку. */
export function uninvoicedCostWaybills<W extends CoverageWaybill>(waybills: readonly W[], lines: readonly WaybillCostLine[]): W[] {
  const invoiced = invoicedWaybillKeys(lines);
  return waybills.filter((w) => !w.payerRecipient && !invoiced.has(w.key));
}

/**
 * Накладні замовлення, які покриває сума періоду перевізника `carrierCode` (див. вгорі файла). Порожньо — замовлення
 * не кандидат цієї суми.
 */
export function periodSumWaybills<W extends CoverageWaybill>(input: {
  overrides: OrderOverrides;
  lines: ReadonlyArray<{ requiresShipping: boolean | null }>;
  waybills: readonly W[];
  costLines: readonly WaybillCostLine[];
  carrierCode: string;
}): W[] {
  if (shippingOverrideOf(input.overrides)) return [];
  if (!needsShipping(input.lines)) return [];
  return uninvoicedCostWaybills(input.waybills, input.costLines).filter((w) => w.carrierCode === input.carrierCode);
}

/** Відбиток набору накладних, покритих часткою (впорядковані ключі). */
export function waybillCoverKey(keys: readonly string[]): string {
  return [...keys].map((k) => k.toLowerCase()).sort().join(",");
}

/** Текстове поле знімка запиту відправлення (`request_snapshot`); не рядок / порожнє — null. */
export function snapshotText(snapshot: unknown, path: readonly string[]): string | null {
  let v: unknown = snapshot;
  for (const p of path) {
    if (!v || typeof v !== "object") return null;
    v = (v as Record<string, unknown>)[p];
  }
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** Країна призначення замовлення: знімок відправлення (перше з валідним кодом) → адреса замовлення. */
export function orderDestinationCountry(shipments: ReadonlyArray<{ destinationCountry: string | null }>, shipCountryCode: string | null): string | null {
  for (const s of shipments) if (s.destinationCountry && /^[A-Z]{2}$/.test(s.destinationCountry)) return s.destinationCountry;
  return shipCountryCode && /^[A-Z]{2}$/.test(shipCountryCode) ? shipCountryCode : null;
}
