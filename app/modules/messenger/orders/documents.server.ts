/**
 * Етап 8 (S8-2A): документи в боті (docs/stage8-design.md §5.6, §8.4) — ВАЖКЕ ЧИТАННЯ без змін, тому відкладені дії
 * без кнопки підтвердження (confirm: false → startDeferredAction: рядок messenger_confirmations одразу «executing»,
 * фонове завдання messenger.action; у демо — одразу після відповіді). Результат — повідомлення про хід замінюється
 * підсумком, файли — окремими документами з protect (заборона пересилання й збереження).
 *
 * - doc.send: етикетка / інвойс / митна декларація перевізника (fetchCarrierDocument — та сама перевірка, що кнопка на
 *   сторінці замовлення) або власний PDF-інвойс застосунку (loadOrderInvoice → documents/invoice-pdf.server.ts);
 * - doc.bulk_invoices / doc.bulk_labels: черга пакування (planDocumentParts — ті самі частини, що масовий друк етапу 7):
 *   інвойси — один PDF на частину ≤ 50, етикетки — mergeCarrierLabels на частину ≤ 25 (пропущені — з причиною);
 *   за один запуск ≤ DOCUMENT_PARTS_PER_RUN частин і ≤ DOCUMENT_RUN_MAX_BYTES (пам'ять сервера), решта — кнопкою
 *   «Наступні частини». Запускає їх ЛИШЕ кнопка з номером частини (w:inv:<n> / w:lbl:<n>): екран без номера показує
 *   перегляд (planQueueDocuments — той самий план, лише читання) з кнопкою «📤 Надіслати» (фінальний огляд, B1 / C2).
 * Усі ці документи містять персональні дані покупця (ім'я, адреса, телефон): при telegram.personalData = off бот їх НЕ
 * надсилає — лише пояснення, де відкрити документ у застосунку. Файл понад межу каналу (Telegram — 50 МБ) не надсилається.
 */
import { z } from "zod";
import { CarrierError } from "~/integrations/carriers/types";
import { planDocumentParts, type DocumentPart, type DocumentPlan } from "~/modules/bulk-operations/documents.server";
import { DOCUMENT_PART_SIZE } from "~/modules/commands/limits";
import { mergeCarrierLabels } from "~/modules/packing/documents.server";
import { fetchCarrierDocument, loadOrderInvoice } from "~/modules/shipments/documents.server";
import { findActiveShipment } from "~/modules/shipments/waybill.server";
import type { ServiceContext } from "~/server/types";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { renderInvoicePdf, renderInvoicesPdf, type InvoicePdfEntry } from "../documents/invoice-pdf.server";
import { bold, card, esc, hideButton, kv } from "../render";
import type { ActionDefinition, ActionRequest, ActionResult, OutButton, OutDocument } from "../types";
import { erased } from "./actions.server";
import { DOCUMENT_ACTION } from "./names";
import { cardButton, orderTarget, serviceErrorText, textOrCode } from "./present";
import { loadOrderState, orderNumbersByIds } from "./queries.server";
import { DOC_ARGS, carrierKindOfDocArg, fileSafeNumber, type DocArg } from "./view";

/** Частин документів черги пакування за один запуск (решта — «Наступні частини»). */
export const DOCUMENT_PARTS_PER_RUN = 5;
/** Сумарний розмір файлів одного запуску (пам'ять сервера; кожен файл окремо — ≤ caps.maxDocumentBytes). */
export const DOCUMENT_RUN_MAX_BYTES = 40 * 1024 * 1024;
/** Рядків «пропущено» в підсумку. */
const SKIPPED_SHOWN = 15;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = z
  .string()
  .regex(UUID_RE)
  .transform((v) => v.toLowerCase());
const sendPayload = z.object({ orderId: uuid, kind: z.enum(DOC_ARGS) }).strict();
const partsPayload = z.object({ from: z.number().int().min(0).max(1000) }).strict();
type SendPayload = z.infer<typeof sendPayload>;
type PartsPayload = z.infer<typeof partsPayload>;

/** Назва виду документа (без емодзі — для підпису файлу; bot.docs.name.<вид>). */
export function documentName(t: ActionRequest<unknown>["t"], kind: DocArg): string {
  return t(`bot.docs.name.${kind}`);
}

/** Розширення файлу за форматом документа перевізника. */
function extensionOf(format: string): string {
  return format === "png" ? "png" : format === "zpl" ? "zpl" : "pdf";
}

/** Документи з персональними даними при personalData = off — відмова з поясненням (§5.6). */
function personalDataOff(req: ActionRequest<unknown>, number: string | null, buttons: OutButton[][]): ActionResult | null {
  if (req.policy.personalData !== "off") return null;
  return {
    html: esc(req.t(number ? "bot.docs.personalOff" : "bot.docs.personalOffBulk", { number: number ?? "" })),
    buttons,
    outcome: "refused",
    code: "personal_data_off",
  };
}

function tooLarge(req: ActionRequest<unknown>): string {
  return req.t("bot.docs.tooLarge", { mb: Math.floor(req.caps.maxDocumentBytes / 1_000_000) });
}

/** Один документ замовлення (w:dl) — відкладене читання. */
export const SEND_DOCUMENT_ACTION: ActionDefinition<SendPayload> = {
  name: DOCUMENT_ACTION.send,
  permissions: ["orders.view"],
  async: true,
  confirm: false,
  parse: (p) => sendPayload.parse(p),
  execute: async (req) => {
    const t = req.t;
    const { orderId, kind } = req.payload;
    const back: OutButton[][] = [[cardButton(t, orderId)]];
    const { order } = await loadOrderState(req.ctx, orderId);
    const refused = personalDataOff(req, order.orderNumber, back);
    if (refused) return { ...refused, ...orderTarget(orderId) };
    const name = documentName(t, kind);
    let file: OutDocument["file"];
    try {
      const carrierKind = carrierKindOfDocArg(kind);
      if (carrierKind === null) {
        const invoice = await loadOrderInvoice(req.ctx, orderId);
        const bytes = await renderInvoicePdf({ invoice, orderNumber: order.orderNumber });
        file = { name: `invoice-${fileSafeNumber(order.orderNumber)}.pdf`, contentType: "application/pdf", bytes };
      } else {
        const active = await findActiveShipment(req.ctx.db, orderId);
        if (!active || active.status !== "created") {
          return { html: esc(t("bot.docs.notAvailable")), buttons: back, outcome: "refused", code: "document.notAvailable", ...orderTarget(orderId) };
        }
        const doc = await fetchCarrierDocument(req.ctx, orderId, active.id, carrierKind);
        file = { name: `${kind}-${fileSafeNumber(order.orderNumber)}.${extensionOf(doc.format)}`, contentType: doc.contentType, bytes: doc.content };
      }
    } catch (e) {
      if (e instanceof CarrierError) {
        return { html: esc(t("bot.docs.carrierError")), buttons: back, outcome: "error", code: "carrier_error", ...orderTarget(orderId) };
      }
      const known = serviceErrorText(e, t);
      if (!known) throw e;
      return { html: esc(known.text), buttons: back, outcome: "refused", code: known.code, ...orderTarget(orderId) };
    }
    if (file.bytes.byteLength > req.caps.maxDocumentBytes) {
      return { html: esc(tooLarge(req)), buttons: back, outcome: "refused", code: "too_large", ...orderTarget(orderId) };
    }
    return {
      html: esc(t("bot.docs.ready", { document: name, number: order.orderNumber })),
      buttons: back,
      outcome: "ok",
      code: "sent",
      ...orderTarget(orderId),
      extra: [{ kind: "document", file, caption: esc(t("bot.docs.caption", { document: name, number: order.orderNumber })), protect: true, buttons: [[hideButton(t)]] }],
    };
  },
};

/** id замовлень частини з шляху сторінки друку (picking/print?ids=… / picking/labels?ids=…). */
export function idsOfPart(part: Pick<DocumentPart, "path">): string[] {
  const query = part.path.includes("?") ? part.path.slice(part.path.indexOf("?") + 1) : "";
  const ids = new URLSearchParams(query).get("ids") ?? "";
  return ids
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter((id) => UUID_RE.test(id));
}

/** Документи черги пакування: інвойси (w:inv) або етикетки (w:lbl). */
export type QueueDocuments = "invoices" | "labels";

export interface QueueDocumentsPlan {
  plan: DocumentPlan;
  /** Частини цього виду документів (інвойси — printParts, етикетки — labelParts). */
  parts: DocumentPart[];
  /** Найбільше замовлень у частині (межа сторінок друку етапу 7: інвойси — 50, етикетки — 25). */
  partSize: number;
}

/**
 * План документів черги пакування — ОДИН для перегляду (екран w:inv / w:lbl без номера частини) і надсилання
 * (doc.bulk_*): planDocumentParts етапу 7 (packing.perform + orders.view), лише читання.
 */
export async function planQueueDocuments(ctx: ServiceContext, which: QueueDocuments): Promise<QueueDocumentsPlan> {
  const plan = await planDocumentParts(ctx, {}, [which === "invoices" ? "invoice" : "labels"]);
  return which === "invoices"
    ? { plan, parts: plan.printParts, partSize: DOCUMENT_PART_SIZE.invoice }
    : { plan, parts: plan.labelParts, partSize: DOCUMENT_PART_SIZE.labels };
}

async function invoicesPdf(req: ActionRequest<PartsPayload>, ids: readonly string[], skipped: Array<{ orderNumber: string; reason: string }>): Promise<Uint8Array | null> {
  const numbers = await orderNumbersByIds(req.ctx, ids);
  const entries: InvoicePdfEntry[] = [];
  for (const id of ids) {
    const orderNumber = numbers.get(id) ?? "—";
    try {
      entries.push({ invoice: await loadOrderInvoice(req.ctx, id), orderNumber });
    } catch {
      // Замовлення зникло / недоступне між плануванням і читанням — пропускаємо з причиною, решта частини йде.
      skipped.push({ orderNumber, reason: "error" });
    }
  }
  return entries.length > 0 ? renderInvoicesPdf(entries) : null;
}

/** Інвойси / етикетки черги пакування частинами (w:inv:<n> / w:lbl:<n>) — відкладене читання. */
async function sendQueueDocuments(req: ActionRequest<PartsPayload>, which: QueueDocuments): Promise<ActionResult> {
  const t = req.t;
  const titleKey = which === "invoices" ? "bot.docs.bulk.invoicesTitle" : "bot.docs.bulk.labelsTitle";
  const verb = which === "invoices" ? VERBS.waybills.allInvoices : VERBS.waybills.allLabels;
  const menu: OutButton[][] = [[{ text: t("bot.waybills.title"), callback: encodeRoute(NS.waybills, VERBS.entry) }]];
  const refused = personalDataOff(req, null, menu);
  if (refused) return refused;
  const { plan, parts } = await planQueueDocuments(req.ctx, which);
  if (parts.length === 0) {
    return { html: card(t(titleKey), [esc(t("bot.docs.bulk.none"))]), buttons: menu, outcome: "refused", code: "nothing_to_send" };
  }
  const from = req.payload.from;
  if (from >= parts.length) {
    return { html: card(t(titleKey), [esc(t("bot.docs.bulk.noMoreParts", { parts: parts.length }))]), buttons: menu, outcome: "refused", code: "no_more_parts" };
  }
  const documents: OutDocument[] = [];
  const skipped: Array<{ orderNumber: string; reason: string }> = [];
  const notes: string[] = [];
  let bytes = 0;
  let index = from;
  for (; index < parts.length && documents.length < DOCUMENT_PARTS_PER_RUN && bytes < DOCUMENT_RUN_MAX_BYTES; index++) {
    const part = parts[index]!;
    const ids = idsOfPart(part);
    let pdf: Uint8Array | null = null;
    if (which === "invoices") {
      pdf = await invoicesPdf(req, ids, skipped);
    } else {
      const merged = await mergeCarrierLabels(req.ctx, ids);
      for (const s of merged.skipped) skipped.push({ orderNumber: s.orderNumber, reason: s.reason });
      pdf = merged.pdf;
    }
    if (!pdf) {
      notes.push(t("bot.docs.bulk.partEmpty", { index: part.index }));
      continue;
    }
    if (pdf.byteLength > req.caps.maxDocumentBytes) {
      notes.push(t("bot.docs.bulk.partTooLarge", { index: part.index }));
      continue;
    }
    bytes += pdf.byteLength;
    const caption = t("bot.docs.bulk.partCaption", {
      title: t(which === "invoices" ? "bot.docs.bulk.invoicesFile" : "bot.docs.bulk.labelsFile"),
      index: part.index,
      first: part.firstOrderNumber,
      last: part.lastOrderNumber,
      count: part.count,
    });
    documents.push({
      kind: "document",
      file: { name: `${which}-part-${part.index}.pdf`, contentType: "application/pdf", bytes: pdf },
      caption: esc(caption),
      protect: true,
      buttons: [[hideButton(t)]],
    });
  }
  const remaining = parts.length - index;
  const skippedLines = skipped
    .slice(0, SKIPPED_SHOWN)
    .map((s) => `• ${esc(s.orderNumber)} — ${esc(textOrCode(t, `bot.docs.bulk.skipReason.${s.reason}`, s.reason))}`);
  const lines = [
    kv(t("bot.docs.bulk.orders"), plan.ready),
    kv(t("bot.docs.bulk.parts"), t("bot.docs.bulk.partsValue", { sent: documents.length, from: from + 1, total: parts.length })),
    plan.blocked > 0 ? kv(t("bot.docs.bulk.notInQueue"), plan.blocked) : null,
    plan.overflow > 0 ? esc(t("bot.docs.bulk.overflow", { count: plan.overflow })) : null,
    ...notes.map((n) => esc(n)),
    skipped.length > 0 ? `${bold(t("bot.docs.bulk.skipped", { count: skipped.length }))}\n${skippedLines.join("\n")}` : null,
    skipped.length > SKIPPED_SHOWN ? esc(t("bot.docs.bulk.more", { count: skipped.length - SKIPPED_SHOWN })) : null,
    documents.length > 0 ? esc(t("bot.docs.bulk.protectNote")) : null,
  ];
  const buttons: OutButton[][] = [];
  if (remaining > 0) buttons.push([{ text: t("bot.docs.bulk.next", { count: remaining }), callback: encodeRoute(NS.waybills, verb, index) }]);
  buttons.push(...menu);
  return {
    html: card(t(titleKey), lines),
    buttons,
    outcome: documents.length > 0 ? "ok" : "refused",
    code: documents.length > 0 ? "sent" : "nothing_sent",
    extra: documents,
  };
}

export const BULK_INVOICES_ACTION: ActionDefinition<PartsPayload> = {
  name: DOCUMENT_ACTION.bulkInvoices,
  permissions: ["orders.view", "packing.perform"],
  async: true,
  confirm: false,
  parse: (p) => partsPayload.parse(p),
  execute: (req) => sendQueueDocuments(req, "invoices"),
};

export const BULK_LABELS_ACTION: ActionDefinition<PartsPayload> = {
  name: DOCUMENT_ACTION.bulkLabels,
  permissions: ["orders.view", "packing.perform"],
  async: true,
  confirm: false,
  parse: (p) => partsPayload.parse(p),
  execute: (req) => sendQueueDocuments(req, "labels"),
};

export const DOCUMENT_ACTIONS: readonly ActionDefinition[] = [erased(SEND_DOCUMENT_ACTION), erased(BULK_INVOICES_ACTION), erased(BULK_LABELS_ACTION)];
