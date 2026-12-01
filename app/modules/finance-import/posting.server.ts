/**
 * Етап 6, WP5: проведення документів перевізника, що НЕ належать замовленню (docs/stage6-design.md §7.3 крок 4,
 * §14.5) — ВНУТРІШНІ функції (F8): актора не перевіряють, грошей не повертають (лише кількості); викликають сервіси
 * імпорту / рахунку (requireFinance) у своїй транзакції під FINANCE_IMPORT_LOCK.
 *
 * Розподіл обов'язків (WP4-fix2, CI2-fix2 §B п. 1): записи рядків, ЗІСТАВЛЕНИХ із замовленням (`inv:<lineId>:m<n>`),
 * проводить WP4 у syncOrderFinance — тут їх немає. Тут лише:
 * - нерозподілені рядки документа, що проводить (номер не знайдено / неоднозначно / пошкоджено / без номера /
 *   скасоване відправлення / інший перевізник): `shipping_unallocated` (мито — `duties_paid` без замовлення) датою
 *   `charge_date ?? invoice_date`, ключ `inv:<lineId>:m<matchVersion>` (financeKeys.invoiceLine) — вартість не губиться;
 * - рахунок лише з підсумком: один `shipping_unallocated` датою рахунку, ключ `inv:<invoiceId>:m1:total`;
 * - зняття з проведення (заміна версії, документ вищого пріоритету, анулювання): сторно цих записів (ядро
 *   reverseEntries — дата й курс оригіналу; закритий місяць → пізній запис).
 * Повторне проведення після сторно — repostEntries (нове покоління ключа `:g<n>`).
 */
import { and, eq, inArray, isNotNull, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Tx } from "~/db/client.server";
import { carrierInvoiceLines, carrierInvoices, financeEntries } from "~/db/schema";
import { isSupportedCurrency, toMinorForCurrency } from "~/lib/decimal";
import { businessDate } from "~/lib/periods";
import type { PostingActor } from "~/modules/finance/core/contracts";
import { repostEntries, reverseEntries, type EntryInput } from "~/modules/finance/core/entries.server";
import { financeKeys } from "~/modules/finance/core/keys";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import { negate } from "./money-utils";

const reversals = alias(financeEntries, "fe_post_rev");

/** Статуси рядків, що лишаються нерозподіленими (вартість періоду). */
export const UNALLOCATED_MATCH_STATUSES = ["unmatched", "ambiguous", "invalid"] as const;

/** Ключ запису підсумку рахунку без рядків. */
export function invoiceTotalKey(invoiceId: string): string {
  return financeKeys.invoiceLine(invoiceId, 1, "total");
}

/**
 * Проводить нерозподілені рядки документа й (для рахунку без рядків) підсумок. Документ має бути діючим і таким, що
 * проводить. Повертає кількості.
 */
export async function postDocumentPeriodEntries(tx: Tx, actor: PostingActor, invoiceId: string, opts: { now: Date; vatPayer: boolean }): Promise<{ inserted: number; reposted: number }> {
  const [doc] = await tx.select().from(carrierInvoices).where(eq(carrierInvoices.id, invoiceId));
  if (!doc || doc.status !== "active" || !doc.posting) return { inserted: 0, reposted: 0 };
  const lines = await tx
    .select()
    .from(carrierInvoiceLines)
    .where(
      and(
        eq(carrierInvoiceLines.invoiceId, invoiceId),
        inArray(carrierInvoiceLines.lineKind, ["charge", "credit"]),
        isNull(carrierInvoiceLines.orderId),
        inArray(carrierInvoiceLines.matchStatus, [...UNALLOCATED_MATCH_STATUSES]),
      ),
    );
  const fallback = doc.invoiceDate ?? businessDate(doc.importedAt);
  const entries: EntryInput[] = [];
  for (const l of lines) {
    const currency = l.currency.trim();
    if (!isSupportedCurrency(currency)) continue;
    const amount = opts.vatPayer && l.amountExclVat !== null ? l.amountExclVat : l.amount;
    if (toMinorForCurrency(amount, currency) === 0n) continue;
    const date = l.chargeDate ?? fallback;
    entries.push({
      idempotencyKey: financeKeys.invoiceLine(l.id, l.matchVersion),
      category: l.chargeType === "customs_duty" ? "duties_paid" : "shipping_unallocated",
      recognizedOn: date,
      fxOn: date,
      amount: negate(amount),
      currency,
      carrierCode: doc.carrierCode,
      shipmentId: l.shipmentId,
      sourceType: "invoice_line",
      sourceId: l.id,
      storeId: doc.storeId,
      details: { invoiceId: doc.id, chargeType: l.chargeType, documentKind: doc.documentKind, matchStatus: l.matchStatus, vatExcluded: opts.vatPayer && l.amountExclVat !== null },
    });
  }
  if (lines.length === 0 && doc.documentKind === "invoice" && doc.controlTotal !== null) {
    const hasLines = await tx.select({ id: carrierInvoiceLines.id }).from(carrierInvoiceLines).where(and(eq(carrierInvoiceLines.invoiceId, invoiceId), inArray(carrierInvoiceLines.lineKind, ["charge", "credit"]))).limit(1);
    const currency = doc.currency?.trim() ?? "";
    if (hasLines.length === 0 && isSupportedCurrency(currency) && toMinorForCurrency(doc.controlTotal, currency) !== 0n) {
      entries.push({
        idempotencyKey: invoiceTotalKey(doc.id),
        category: "shipping_unallocated",
        recognizedOn: fallback,
        fxOn: fallback,
        amount: negate(doc.controlTotal),
        currency,
        carrierCode: doc.carrierCode,
        sourceType: "invoice_line",
        sourceId: doc.id,
        storeId: doc.storeId,
        details: { invoiceId: doc.id, chargeType: "total", documentKind: doc.documentKind },
      });
    }
  }
  if (entries.length === 0) return { inserted: 0, reposted: 0 };
  const r = await repostEntries(tx, actor, entries, { now: opts.now });
  return { inserted: r.inserted, reposted: r.reposted };
}

/** Діючі записи періоду документа (рядки без замовлення й підсумок) — лише id (без сум). */
export async function activePeriodEntryIds(tx: Tx, invoiceId: string, lineIds?: readonly string[]): Promise<string[]> {
  const ids = lineIds ?? (await tx.select({ id: carrierInvoiceLines.id }).from(carrierInvoiceLines).where(eq(carrierInvoiceLines.invoiceId, invoiceId))).map((r) => r.id);
  const sources = [...new Set([invoiceId, ...ids])];
  const out: string[] = [];
  for (let i = 0; i < sources.length; i += 500) {
    const chunk = sources.slice(i, i + 500);
    const rows = await tx
      .select({ id: financeEntries.id })
      .from(financeEntries)
      .where(
        and(
          eq(financeEntries.storeId, DEFAULT_STORE_ID),
          eq(financeEntries.sourceType, "invoice_line"),
          isNull(financeEntries.orderId),
          inArray(financeEntries.sourceId, chunk),
          isNull(financeEntries.reversesEntryId),
          notExists(tx.select({ one: sql`1` }).from(reversals).where(eq(reversals.reversesEntryId, financeEntries.id))),
        ),
      );
    out.push(...rows.map((r) => r.id));
  }
  return out;
}

/** Сторно записів періоду документа (або вказаних рядків). */
export async function unpostDocumentPeriodEntries(tx: Tx, actor: PostingActor, invoiceId: string, opts: { now: Date; reasonCode: string; lineIds?: readonly string[] }): Promise<{ reversed: number }> {
  const ids = await activePeriodEntryIds(tx, invoiceId, opts.lineIds);
  if (ids.length === 0) return { reversed: 0 };
  return reverseEntries(tx, actor, ids, { now: opts.now, reasonCode: opts.reasonCode });
}

/** Замовлення рядків документів (для синхронізації після зміни проведення). */
export async function orderIdsOfInvoices(tx: Tx, invoiceIds: readonly string[]): Promise<string[]> {
  if (invoiceIds.length === 0) return [];
  const rows = await tx
    .selectDistinct({ orderId: carrierInvoiceLines.orderId })
    .from(carrierInvoiceLines)
    .where(and(inArray(carrierInvoiceLines.invoiceId, [...invoiceIds]), isNotNull(carrierInvoiceLines.orderId)));
  return rows.map((r) => r.orderId!).filter(Boolean);
}
