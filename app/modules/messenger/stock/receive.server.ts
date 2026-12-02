/**
 * Етап 8 (S8-2B): приймання на склад з бота (простір "s", дієслово rcv; docs/stage8-design.md §8.3).
 *
 * Три потоки, кожен закінчується перевіркою (попередній перегляд команди складу — нічого не змінює) і підтвердженням:
 *   «📦 На склад»  — товар (пошук) → кількість → причина → «warehouse.receive_stock»      → команда receive_stock;
 *   «🏭 З партії»  — партія → «усе, що лишилося» АБО позиція → якісні → брак → «warehouse.receive_production»
 *                   → команда receive_production (надходження з виробництва не скасовується);
 *   «🧴 Матеріали» — матеріал → кількість → «warehouse.receive_material»                   → команда material_receive.
 * Виконання — ЛИШЕ наявний шар команд складу: runWarehouseCommand(ctx, команда, вхід, {confirmed: true, via: "telegram"})
 * (дозвіл warehouse.receive перевіряють ядро, команда й сервіс; журнал audit_log warehouse.command_* з via). operationId
 * команди = id підтвердження (uuid): той самий підтверджений намір, виконаний повторно, команда впізнає як «replay» і
 * не змінює залишок удруге (ключі manual:<id>, production_receipts.idempotency_key = id, manual:<id>:<матеріал>).
 * Перегляд перед підтвердженням — та сама команда без confirmed з одноразовим uuid (нічого не записує).
 */
import { z } from "zod";
import { can, requirePermission } from "~/domain/permissions";
import { formatNumber } from "~/lib/format";
import { businessDate } from "~/lib/periods";
import { listMaterials } from "~/modules/packaging/materials.server";
import { LIMITS as PRODUCTION_LIMITS, RECEIVABLE_STATUSES } from "~/modules/production/calc";
import { getBatchDetail, listBatches } from "~/modules/production/queries.server";
import {
  formatWarehouseCommandOutcome,
  newCommandOperationId,
  runWarehouseCommand,
  type WarehouseCommandName,
  type WarehouseCommandOutcome,
} from "~/modules/warehouse/commands.server";
import { MAX_OPERATION_QUANTITY, RECEIPT_REASONS, type ReceiptReason } from "~/modules/warehouse/constants";
import { getStockItemCard } from "~/modules/warehouse/stock.server";
import { MESSENGER_LIMITS } from "../constants";
import { confirmationReply } from "../confirm.server";
import { RESULT_CODE_RE } from "../errors.server";
import { extractProductTerms } from "../interpreter/products";
import { button, card, esc, fitButtonRows, layoutButtons, messageReply, note, pageLabel, paginate, pagerRow, respond } from "../render";
import { clearStateFor, setStateFor } from "../state.server";
import type { ActionDefinition, ActionRequest, ActionResult, BotReply, BotRequest, ConversationState, OutButton } from "../types";
import { STOCK_NS, STOCK_STEPS, SV, buttonLabel, pageArg, parseQuantity, stockRoute, uuidArg, variantLabel } from "./common";
import { stockRowByVariant } from "./search.server";
import { notFoundReply, prompt, searchFlow, staleReply, stockBack, toItemButton } from "./views.server";

const ACTION = "s.rcv";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Позицій партії кнопками (решта — у застосунку). */
const MAX_LINE_BUTTONS = 6;

export const RECEIVE_ACTION_NAMES = {
  stock: "warehouse.receive_stock",
  production: "warehouse.receive_production",
  material: "warehouse.receive_material",
} as const;

const receiveBack = (req: Pick<BotRequest, "t">): OutButton => ({ text: req.t("bot.stock.rcv.btn.back"), callback: stockRoute(SV.receive) });

function rcvTitle(req: Pick<BotRequest, "t">): string {
  return req.t("bot.stock.rcv.title");
}

// ---------------------------------------------------------------------------------------------------------------
// Маршрути s:rcv[:…]
// ---------------------------------------------------------------------------------------------------------------

/**
 * s:rcv — меню; st[:<variantId>] — на склад; rs:<причина>; b[:<сторінка>|:<batchId>]; br:<batchId> — решта партії;
 * bl:<batchId>:<позиція> — позиція партії; d0 — без браку; m[:<сторінка>|:<materialId>] — матеріали.
 */
export async function receiveVerb(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.receive");
  const [sub, a, b] = args;
  switch (sub) {
    case undefined:
      return receiveMenu(req);
    case "st": {
      if (a === undefined) {
        await setStateFor(req, { ns: STOCK_NS, step: STOCK_STEPS.rcvFind, data: {} });
        return prompt(req, card(rcvTitle(req), [esc(req.t("bot.stock.rcv.askItem"))]), req.t("bot.stock.search.placeholder"), { action: ACTION }, [[receiveBack(req)]]);
      }
      const id = uuidArg(a);
      return id ? chooseStockItem(req, id) : staleReply(req, ACTION);
    }
    case "rs":
      return chooseReason(req, a);
    case "b": {
      const page = a === undefined ? 0 : pageArg(a);
      if (page !== null) return batchList(req, page);
      const id = uuidArg(a);
      return id ? batchOptions(req, id) : staleReply(req, ACTION);
    }
    case "br": {
      const id = uuidArg(a);
      return id ? confirmBatch(req, id, "remaining") : staleReply(req, ACTION);
    }
    case "bl": {
      const id = uuidArg(a);
      const index = pageArg(b);
      return id && index !== null ? chooseBatchLine(req, id, index) : staleReply(req, ACTION);
    }
    case "d0": {
      const st = req.link.state;
      if (!st || st.ns !== STOCK_NS || st.step !== STOCK_STEPS.rcvDefective) return staleReply(req, ACTION, "bot.stock.stateLost");
      return confirmLineFromState(req, st, 0);
    }
    case "m": {
      const page = a === undefined ? 0 : pageArg(a);
      if (page !== null) return materialList(req, page);
      const id = uuidArg(a);
      return id ? chooseMaterial(req, id) : staleReply(req, ACTION);
    }
    default:
      return staleReply(req, ACTION);
  }
}

/** Текст у стані приймання: пошук товару / кількість / якісні / брак / кількість матеріалу. */
export async function receiveInput(req: BotRequest, state: ConversationState, text: string): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.receive");
  const t = req.t;
  const max = (m: number) => formatNumber(m, req.locale);
  switch (state.step) {
    case STOCK_STEPS.rcvFind: {
      const terms = extractProductTerms(text);
      if (terms.length === 0) return prompt(req, esc(t("bot.stock.rcv.askItem")), t("bot.stock.search.placeholder"), { action: ACTION, outcome: "invalid" }, [[receiveBack(req)]]);
      return searchFlow(req, terms, {
        step: STOCK_STEPS.rcvFind,
        action: ACTION,
        title: rcvTitle(req),
        placeholder: t("bot.stock.search.placeholder"),
        route: (r) => stockRoute(SV.receive, "st", r.variantId),
        onSingle: (r) => chooseStockItem(req, r.variantId),
        keepStateOnList: true,
        stateOnNone: true,
      });
    }
    case STOCK_STEPS.rcvQty: {
      const variantId = String(state.data.variantId ?? "");
      const quantity = parseQuantity(text, { min: 1, max: MAX_OPERATION_QUANTITY });
      if (quantity === null || !UUID_RE.test(variantId)) {
        return prompt(req, esc(t("bot.stock.badQty", { max: max(MAX_OPERATION_QUANTITY) })), t("bot.stock.qtyPlaceholder"), { action: ACTION, outcome: "invalid" }, [[receiveBack(req)]]);
      }
      await setStateFor(req, { ns: STOCK_NS, step: STOCK_STEPS.rcvReason, data: { variantId, quantity } });
      const reasons = RECEIPT_REASONS.map((r) => button(t(`warehouse.reason.${r}`), stockRoute(SV.receive, "rs", r)));
      return messageReply(card(rcvTitle(req), [esc(t("bot.stock.rcv.askReason", { quantity: max(quantity) }))]), note(ACTION), {
        buttons: fitButtonRows([...layoutButtons(reasons, req.caps, 2), [receiveBack(req)]], req.caps),
      });
    }
    case STOCK_STEPS.rcvReason: {
      // Причину обирають кнопкою — повторюємо кнопки.
      const reasons = RECEIPT_REASONS.map((r) => button(t(`warehouse.reason.${r}`), stockRoute(SV.receive, "rs", r)));
      return messageReply(card(rcvTitle(req), [esc(t("bot.stock.rcv.reasonButtons"))]), note(ACTION, "invalid"), {
        buttons: fitButtonRows([...layoutButtons(reasons, req.caps, 2), [receiveBack(req)]], req.caps),
      });
    }
    case STOCK_STEPS.rcvGood: {
      const good = parseQuantity(text, { min: 0, max: PRODUCTION_LIMITS.quantity });
      if (good === null) return prompt(req, esc(t("bot.stock.rcv.badCount", { max: max(PRODUCTION_LIMITS.quantity) })), t("bot.stock.qtyPlaceholder"), { action: ACTION, outcome: "invalid" }, [[receiveBack(req)]]);
      await setStateFor(req, { ns: STOCK_NS, step: STOCK_STEPS.rcvDefective, data: { batchId: String(state.data.batchId ?? ""), line: Number(state.data.line), good } });
      return prompt(req, card(rcvTitle(req), [esc(t("bot.stock.rcv.askDefective", { good: max(good) }))]), t("bot.stock.qtyPlaceholder"), { action: ACTION }, [
        [button(t("bot.stock.rcv.zero"), stockRoute(SV.receive, "d0"))],
        [receiveBack(req)],
      ]);
    }
    case STOCK_STEPS.rcvDefective: {
      const defective = parseQuantity(text, { min: 0, max: PRODUCTION_LIMITS.quantity });
      if (defective === null) return prompt(req, esc(t("bot.stock.rcv.badCount", { max: max(PRODUCTION_LIMITS.quantity) })), t("bot.stock.qtyPlaceholder"), { action: ACTION, outcome: "invalid" }, [[receiveBack(req)]]);
      return confirmLineFromState(req, state, defective);
    }
    case STOCK_STEPS.rcvMaterialQty: {
      const materialId = String(state.data.materialId ?? "");
      const quantity = parseQuantity(text, { min: 1, max: MAX_OPERATION_QUANTITY });
      if (quantity === null || !UUID_RE.test(materialId)) {
        return prompt(req, esc(t("bot.stock.badQty", { max: max(MAX_OPERATION_QUANTITY) })), t("bot.stock.qtyPlaceholder"), { action: ACTION, outcome: "invalid" }, [[receiveBack(req)]]);
      }
      return confirmMaterial(req, materialId, quantity);
    }
    default:
      await clearStateFor(req);
      return staleReply(req, ACTION, "bot.stock.stateLost");
  }
}

function receiveMenu(req: BotRequest): BotReply {
  const t = req.t;
  return respond(
    req,
    card(rcvTitle(req), [esc(t("bot.stock.rcv.choose"))]),
    [
      [button(t("bot.stock.rcv.btn.stock"), stockRoute(SV.receive, "st"))],
      [button(t("bot.stock.rcv.btn.batch"), stockRoute(SV.receive, "b"))],
      [button(t("bot.stock.rcv.btn.material"), stockRoute(SV.receive, "m"))],
      [stockBack(req)],
    ],
    note(ACTION),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Перевірка (попередній перегляд команди) → підтвердження
// ---------------------------------------------------------------------------------------------------------------

/** Чи заблоковано підтвердження за переглядом (партія не в стані, нічого не лишилося, понад залишок). */
function previewBlocked(outcome: WarehouseCommandOutcome): boolean {
  if (outcome.status !== "confirmation_required") return true;
  const p = outcome.preview as { kind?: string; blockedReason?: string | null; insufficient?: boolean } | null;
  return Boolean(p?.blockedReason) || p?.insufficient === true;
}

async function previewAndConfirm(
  req: BotRequest,
  opts: { command: WarehouseCommandName; action: string; input: Record<string, unknown>; payload: Record<string, unknown>; title: string; lines?: string[]; back: OutButton },
): Promise<BotReply> {
  // Перегляд: та сама команда БЕЗ confirmed і з одноразовим uuid — нічого не записує (warehouse/commands.server.ts).
  const preview = await runWarehouseCommand(req.ctx, opts.command, { ...opts.input, operationId: newCommandOperationId() }, { via: "telegram" });
  const text = esc(formatWarehouseCommandOutcome(preview, req.locale));
  if (previewBlocked(preview)) {
    const outcome = preview.status === "refused" && preview.reason === "forbidden" ? "forbidden" : preview.status === "refused" ? "invalid" : "refused";
    return messageReply(card(opts.title, [...(opts.lines ?? []), text]), note(ACTION, outcome), { buttons: [[opts.back]] });
  }
  return confirmationReply(req, {
    action: opts.action,
    payload: opts.payload,
    html: card(opts.title, [...(opts.lines ?? []), text]),
    journalAction: ACTION,
  });
}

// --- на склад ---

/** Посилання команди на варіант: точний SKU, інакше штрихкод (команда приймає рівно одне). */
function refOf(row: { sku: string | null; barcode: string | null }): { sku: string } | { barcode: string } | null {
  if (row.sku && row.sku.trim()) return { sku: row.sku.trim() };
  if (row.barcode && /^[0-9A-Za-z-]+$/.test(row.barcode.trim())) return { barcode: row.barcode.trim() };
  return null;
}

async function chooseStockItem(req: BotRequest, id: string): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const card0 = await getStockItemCard(req.ctx.db, id);
  if (!card0 || card0.kind !== "product" || !card0.variantId) return notFoundReply(req, ACTION);
  const item = variantLabel(card0.title, card0.variantTitle, 80);
  if (!refOf(card0)) {
    await clearStateFor(req);
    return respond(req, card(rcvTitle(req), [esc(item), esc(req.t("bot.stock.rcv.noRef"))]), [[receiveBack(req)]], note(ACTION, "refused"));
  }
  await setStateFor(req, { ns: STOCK_NS, step: STOCK_STEPS.rcvQty, data: { variantId: card0.variantId } });
  return prompt(
    req,
    card(rcvTitle(req), [esc(req.t("bot.stock.rcv.askQty", { item, max: formatNumber(MAX_OPERATION_QUANTITY, req.locale) }))]),
    req.t("bot.stock.qtyPlaceholder"),
    { action: ACTION },
    [[receiveBack(req)]],
  );
}

async function chooseReason(req: BotRequest, reason: string | undefined): Promise<BotReply> {
  const st = req.link.state;
  if (!st || st.ns !== STOCK_NS || st.step !== STOCK_STEPS.rcvReason) return staleReply(req, ACTION, "bot.stock.stateLost");
  if (!reason || !(RECEIPT_REASONS as readonly string[]).includes(reason)) return staleReply(req, ACTION);
  const variantId = String(st.data.variantId ?? "");
  const quantity = Number(st.data.quantity);
  await clearStateFor(req);
  if (!UUID_RE.test(variantId) || !Number.isSafeInteger(quantity) || quantity < 1) return staleReply(req, ACTION, "bot.stock.stateLost");
  const row = await stockRowByVariant(req.ctx, variantId);
  const ref = row ? refOf(row) : null;
  if (!row || !ref) return notFoundReply(req, ACTION);
  const t = req.t;
  return previewAndConfirm(req, {
    command: "receive_stock",
    action: RECEIVE_ACTION_NAMES.stock,
    input: { ...ref, quantity, defectiveQuantity: 0, reason },
    payload: { variantId, ...ref, quantity, reason },
    title: t("bot.stock.rcv.confirmTitle"),
    lines: [esc(`${t("bot.stock.rcv.reason")}: ${t(`warehouse.reason.${reason}`)}`)],
    back: toItemButton(req, variantId),
  });
}

// --- з партії ---

async function batchList(req: BotRequest, page: number): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const t = req.t;
  const size = MESSENGER_LIMITS.listPageSize;
  const today = businessDate(req.ctx.now());
  let list = await listBatches(req.ctx.db, { statuses: [...RECEIVABLE_STATUSES] }, { today, includeCosts: false, limit: size, offset: page * size });
  const pageCount = Math.max(1, Math.ceil(list.total / size));
  const current = Math.min(page, pageCount - 1);
  if (current !== page) list = await listBatches(req.ctx.db, { statuses: [...RECEIVABLE_STATUSES] }, { today, includeCosts: false, limit: size, offset: current * size });
  if (list.total === 0) return respond(req, card(rcvTitle(req), [esc(t("bot.stock.rcv.noBatches"))]), [[receiveBack(req)]], note(ACTION));
  const n = (v: number) => formatNumber(v, req.locale);
  const buttons = list.rows.map((r) =>
    button(buttonLabel(`${r.number} · ${t("bot.stock.rcv.remainingShort", { count: n(r.totals.remaining) })}`), stockRoute(SV.receive, "b", r.id)),
  );
  const lines = [esc(t("bot.stock.rcv.chooseBatch")), pageLabel(t, current, pageCount) ? esc(pageLabel(t, current, pageCount)) : null];
  return respond(
    req,
    card(rcvTitle(req), lines),
    [...layoutButtons(buttons, req.caps, 2), pagerRow(t, { ns: STOCK_NS, verb: SV.receive, args: ["b"] }, current, pageCount), [receiveBack(req)]],
    note(ACTION),
  );
}

async function batchOptions(req: BotRequest, batchId: string): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const t = req.t;
  const detail = await getBatchDetail(req.ctx.db, batchId, { today: businessDate(req.ctx.now()), includeCosts: false });
  if (!detail) return notFoundReply(req, ACTION);
  const n = (v: number) => formatNumber(v, req.locale);
  const back: OutButton = { text: t("bot.stock.rcv.btn.batches"), callback: stockRoute(SV.receive, "b") };
  if (!detail.allowed.receive || detail.totals.remaining <= 0) {
    const reason = detail.allowed.receive ? t("bot.stock.rcv.nothingLeft") : t("bot.stock.rcv.notReceivable", { status: t(`productionStatus.${detail.batch.status}`) });
    return respond(req, card(t("bot.stock.rcv.batchTitle", { number: detail.batch.number }), [esc(reason)]), [[back]], note(ACTION, "refused", { type: "production_batch", id: batchId }));
  }
  const eligible = detail.lines.map((l, index) => ({ l, index })).filter(({ l }) => l.remaining > 0);
  const lineButtons = eligible
    .slice(0, MAX_LINE_BUTTONS)
    .map(({ l, index }) => button(buttonLabel(`${variantLabel(l.productTitle, l.variantTitle, 30)} (${n(l.remaining)})`), stockRoute(SV.receive, "bl", batchId, index)));
  const lines = [
    esc(detail.batch.title),
    esc(t("bot.stock.rcv.batchChoose")),
    eligible.length > MAX_LINE_BUTTONS ? esc(t("bot.stock.rcv.moreLines", { count: n(eligible.length - MAX_LINE_BUTTONS) })) : null,
  ];
  return respond(
    req,
    card(t("bot.stock.rcv.batchTitle", { number: detail.batch.number }), lines),
    [[button(t("bot.stock.rcv.remaining", { count: n(detail.totals.remaining) }), stockRoute(SV.receive, "br", batchId))], ...lineButtons.map((b) => [b]), [back]],
    note(ACTION, "ok", { type: "production_batch", id: batchId }),
  );
}

async function chooseBatchLine(req: BotRequest, batchId: string, index: number): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const detail = await getBatchDetail(req.ctx.db, batchId, { today: businessDate(req.ctx.now()), includeCosts: false });
  const line = detail?.lines[index];
  if (!detail || !line) return notFoundReply(req, ACTION);
  const item = variantLabel(line.productTitle, line.variantTitle, 80);
  await setStateFor(req, { ns: STOCK_NS, step: STOCK_STEPS.rcvGood, data: { batchId, line: index } });
  return prompt(
    req,
    card(req.t("bot.stock.rcv.batchTitle", { number: detail.batch.number }), [
      esc(req.t("bot.stock.rcv.askGood", { item, remaining: formatNumber(line.remaining, req.locale) })),
    ]),
    req.t("bot.stock.qtyPlaceholder"),
    { action: ACTION },
    [[receiveBack(req)]],
  );
}

async function confirmLineFromState(req: BotRequest, state: ConversationState, defective: number): Promise<BotReply> {
  const batchId = String(state.data.batchId ?? "");
  const index = Number(state.data.line);
  const good = Number(state.data.good);
  await clearStateFor(req);
  if (!UUID_RE.test(batchId) || !Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(good) || good < 0) {
    return staleReply(req, ACTION, "bot.stock.stateLost");
  }
  if (good + defective < 1) return prompt(req, esc(req.t("bot.stock.rcv.needOne")), req.t("bot.stock.qtyPlaceholder"), { action: ACTION, outcome: "invalid" }, [[receiveBack(req)]]);
  return confirmBatch(req, batchId, { index, good, defective });
}

async function confirmBatch(req: BotRequest, batchId: string, what: "remaining" | { index: number; good: number; defective: number }): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const t = req.t;
  const detail = await getBatchDetail(req.ctx.db, batchId, { today: businessDate(req.ctx.now()), includeCosts: false });
  if (!detail) return notFoundReply(req, ACTION);
  const back: OutButton = { text: t("bot.stock.rcv.btn.batches"), callback: stockRoute(SV.receive, "b") };
  let lines: "remaining" | Array<Record<string, unknown>> = "remaining";
  if (what !== "remaining") {
    const line = detail.lines[what.index];
    if (!line) return notFoundReply(req, ACTION);
    const row = await stockRowByVariant(req.ctx, line.variantId);
    const ref = row ? refOf(row) : null;
    if (!ref) return respond(req, card(rcvTitle(req), [esc(t("bot.stock.rcv.lineNoRef"))]), [[back]], note(ACTION, "refused"));
    lines = [{ ...ref, good: what.good, defective: what.defective }];
  }
  const input = { batchNumber: detail.batch.number, lines };
  return previewAndConfirm(req, {
    command: "receive_production",
    action: RECEIVE_ACTION_NAMES.production,
    input,
    payload: { batchId, ...input },
    title: t("bot.stock.rcv.confirmBatchTitle"),
    lines: [esc(t("bot.stock.rcv.irreversible"))],
    back,
  });
}

// --- матеріали ---

async function materialList(req: BotRequest, page: number): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const t = req.t;
  // Собівартість матеріалів боту не потрібна: includeCosts: false для всіх (і працівника, і власника).
  const { rows } = await listMaterials(req.ctx.db, { activity: "active" }, { includeCosts: false, now: req.ctx.now() });
  if (rows.length === 0) return respond(req, card(rcvTitle(req), [esc(t("bot.stock.rcv.noMaterials"))]), [[receiveBack(req)]], note(ACTION));
  const p = paginate(rows, page);
  const n = (v: number) => formatNumber(v, req.locale);
  const buttons = p.items.map((m) => button(buttonLabel(`${m.name} (${n(m.onHand)} ${t(`materialUnit.${m.unit}`)})`), stockRoute(SV.receive, "m", m.id)));
  const label = pageLabel(t, p.page, p.pageCount);
  return respond(
    req,
    card(rcvTitle(req), [esc(t("bot.stock.rcv.chooseMaterial")), label ? esc(label) : null]),
    [...layoutButtons(buttons, req.caps, 2), pagerRow(t, { ns: STOCK_NS, verb: SV.receive, args: ["m"] }, p.page, p.pageCount), [receiveBack(req)]],
    note(ACTION),
  );
}

async function materialById(req: BotRequest, materialId: string) {
  const { rows } = await listMaterials(req.ctx.db, { activity: "all", ids: [materialId] }, { includeCosts: false, now: req.ctx.now() });
  return rows[0] ?? null;
}

async function chooseMaterial(req: BotRequest, materialId: string): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const m = await materialById(req, materialId);
  if (!m) return notFoundReply(req, ACTION);
  await setStateFor(req, { ns: STOCK_NS, step: STOCK_STEPS.rcvMaterialQty, data: { materialId: m.id } });
  return prompt(
    req,
    card(rcvTitle(req), [
      esc(req.t("bot.stock.rcv.askMaterialQty", { item: `${m.name} (${m.code})`, unit: req.t(`materialUnit.${m.unit}`), max: formatNumber(MAX_OPERATION_QUANTITY, req.locale) })),
    ]),
    req.t("bot.stock.qtyPlaceholder"),
    { action: ACTION },
    [[receiveBack(req)]],
  );
}

async function confirmMaterial(req: BotRequest, materialId: string, quantity: number): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  await clearStateFor(req);
  const m = await materialById(req, materialId);
  if (!m) return notFoundReply(req, ACTION);
  const input = { code: m.code, quantity };
  return previewAndConfirm(req, {
    command: "material_receive",
    action: RECEIVE_ACTION_NAMES.material,
    input,
    payload: { materialId: m.id, ...input },
    title: req.t("bot.stock.rcv.confirmMaterialTitle"),
    back: { text: req.t("bot.stock.btn.toItem"), callback: stockRoute(SV.item, m.id) },
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Дії після підтвердження (operationId = id підтвердження)
// ---------------------------------------------------------------------------------------------------------------

const ref = z.object({ sku: z.string().trim().min(1).max(64).optional(), barcode: z.string().trim().min(1).max(64).optional() });
const exactlyOne = (v: { sku?: string; barcode?: string }) => (v.sku ? 1 : 0) + (v.barcode ? 1 : 0) === 1;

const stockPayload = z
  .object({ variantId: z.string().regex(UUID_RE), quantity: z.number().int().min(1).max(MAX_OPERATION_QUANTITY), reason: z.enum(RECEIPT_REASONS) })
  .extend(ref.shape)
  .strict()
  .refine(exactlyOne, "exactly one of sku or barcode");
type StockPayload = z.infer<typeof stockPayload>;

const productionLine = ref
  .extend({ good: z.number().int().min(0).max(PRODUCTION_LIMITS.quantity), defective: z.number().int().min(0).max(PRODUCTION_LIMITS.quantity) })
  .strict()
  .refine(exactlyOne, "exactly one of sku or barcode")
  .refine((l) => l.good + l.defective >= 1, "good + defective ≥ 1");
const productionPayload = z
  .object({
    batchId: z.string().regex(UUID_RE),
    batchNumber: z.string().regex(/^PB-\d{4}-\d{4,9}$/),
    lines: z.union([z.literal("remaining"), z.array(productionLine).length(1)]),
  })
  .strict();
type ProductionPayload = z.infer<typeof productionPayload>;

const materialPayload = z
  .object({ materialId: z.string().regex(UUID_RE), code: z.string().trim().min(1).max(64), quantity: z.number().int().min(1).max(MAX_OPERATION_QUANTITY) })
  .strict();
type MaterialPayload = z.infer<typeof materialPayload>;

/** Код результату для журналу й підтвердження (той самий шаблон, що CHECK result_code). */
function resultCode(outcome: WarehouseCommandOutcome): string {
  switch (outcome.status) {
    case "ok": {
      const r = (outcome.data as { result?: unknown } | null)?.result;
      return typeof r === "string" && RESULT_CODE_RE.test(r) ? r : "ok";
    }
    case "refused":
      return outcome.reason;
    case "error":
      return RESULT_CODE_RE.test(outcome.code) ? outcome.code : "error";
    default:
      return "unexpected_preview";
  }
}

/** Виконання підтвердженої команди складу (operationId = id підтвердження) і людський результат. */
async function runConfirmed(
  req: ActionRequest<Record<string, unknown>>,
  command: WarehouseCommandName,
  input: Record<string, unknown>,
  extra: { buttons: OutButton[][]; target?: { type: "production_batch" | "material"; id: string } },
): Promise<ActionResult> {
  const t = req.t;
  const outcome = await runWarehouseCommand(req.ctx, command, { ...input, operationId: req.confirmationId }, { confirmed: true, via: "telegram" });
  const text = esc(formatWarehouseCommandOutcome(outcome, req.locale));
  const target = extra.target ? { targetType: extra.target.type, targetId: extra.target.id } : {};
  if (outcome.status === "ok") return { html: card(t("bot.stock.rcv.done"), [text]), buttons: extra.buttons, outcome: "ok", code: resultCode(outcome), ...target };
  const failed = outcome.status === "refused" ? (outcome.reason === "forbidden" ? "forbidden" : "invalid") : outcome.status === "error" ? "refused" : "error";
  return { html: card(rcvTitle(req), [text]), buttons: extra.buttons, outcome: failed, code: resultCode(outcome), ...target };
}

export const RECEIVE_STOCK_ACTION: ActionDefinition<StockPayload> = {
  name: RECEIVE_ACTION_NAMES.stock,
  permissions: ["warehouse.receive"],
  // Без фонового завдання: команда швидка (база); повтор однаково безпечний — operationId = id підтвердження.
  async: false,
  parse: (payload) => stockPayload.parse(payload),
  execute: (req) => {
    const p = req.payload;
    const input = { ...(p.sku ? { sku: p.sku } : { barcode: p.barcode }), quantity: p.quantity, defectiveQuantity: 0, reason: p.reason as ReceiptReason };
    return runConfirmed(req as ActionRequest<Record<string, unknown>>, "receive_stock", input, { buttons: [[toItemButton(req, p.variantId), stockBack(req)]] });
  },
};

export const RECEIVE_PRODUCTION_ACTION: ActionDefinition<ProductionPayload> = {
  name: RECEIVE_ACTION_NAMES.production,
  permissions: ["warehouse.receive"],
  async: false,
  parse: (payload) => productionPayload.parse(payload),
  execute: (req) => {
    const p = req.payload;
    return runConfirmed(
      req as ActionRequest<Record<string, unknown>>,
      "receive_production",
      { batchNumber: p.batchNumber, lines: p.lines, allowOverReceipt: false },
      { buttons: [[button(req.t("bot.stock.btn.openBatch"), stockRoute(SV.batch, p.batchId)), stockBack(req)]], target: { type: "production_batch", id: p.batchId } },
    );
  },
};

export const RECEIVE_MATERIAL_ACTION: ActionDefinition<MaterialPayload> = {
  name: RECEIVE_ACTION_NAMES.material,
  permissions: ["warehouse.receive"],
  async: false,
  parse: (payload) => materialPayload.parse(payload),
  execute: (req) => {
    const p = req.payload;
    return runConfirmed(req as ActionRequest<Record<string, unknown>>, "material_receive", { code: p.code, quantity: p.quantity }, {
      buttons: [[toItemButton(req, p.materialId), stockBack(req)]],
      target: { type: "material", id: p.materialId },
    });
  },
};

export const RECEIVE_ACTIONS: readonly ActionDefinition[] = [
  RECEIVE_STOCK_ACTION as unknown as ActionDefinition,
  RECEIVE_PRODUCTION_ACTION as unknown as ActionDefinition,
  RECEIVE_MATERIAL_ACTION as unknown as ActionDefinition,
];

/** Чи може актор приймати (кнопки меню). */
export function canReceive(req: Pick<BotRequest, "actor">): boolean {
  return can(req.actor, "warehouse.receive");
}
