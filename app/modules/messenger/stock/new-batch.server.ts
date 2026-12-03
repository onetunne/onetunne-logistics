/**
 * Етап 8 (S8-2B): нова виробнича партія з бота (простір "s", дієслово nb; docs/stage8-design.md §8.3).
 *
 * Потік: «➕ Нова партія» → назва / SKU / модель / колір (пошук, вибір варіанта кнопкою) → кількість → планова дата
 * (необов'язково, «Без дати») → підтвердження «production.create» → createBatch (production/batches.server.ts;
 * production.manage перевіряє і ядро — ActionDefinition.permissions, і сам сервіс). Партія — «Заплановано», без
 * собівартості (ціни додає власник у застосунку: поля собівартості — лише finance.view).
 *
 * ІДЕМПОТЕНТНІСТЬ: createBatch НЕ має ключа ідемпотентності. Тому дія НЕ фонова (async: false): виконується рівно один
 * раз у запиті натискання «Підтвердити» — після CAS pending → executing за version (confirm.server.ts); подвійне
 * натискання / повтор оновлення бачить «executing» / «done» і нічого не повторює (тест). Додатковий запобіжник: id
 * підтвердження записується в нотатку партії, і перед створенням дія шукає партію з цим id (повторне виконання того самого
 * підтвердження повертає вже створену партію — «already_created»).
 */
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { productionBatches } from "~/db/schema";
import { requirePermission } from "~/domain/permissions";
import { formatIsoDate, formatNumber } from "~/lib/format";
import { businessDate } from "~/lib/periods";
import { createBatch } from "~/modules/production/batches.server";
import { LIMITS as PRODUCTION_LIMITS } from "~/modules/production/calc";
import type { ServiceContext } from "~/server/types";
import { confirmationReply } from "../confirm.server";
import { extractProductTerms } from "../interpreter/products";
import { button, card, esc, kv, truncate } from "../render";
import { clearStateFor, setStateFor } from "../state.server";
import type { ActionDefinition, BotReply, BotRequest, ConversationState } from "../types";
import { STOCK_NS, STOCK_STEPS, SV, parseDateInput, parseQuantity, stockRoute, uuidArg, variantLabel } from "./common";
import { stockRowByVariant } from "./search.server";
import { notFoundReply, prompt, searchFlow, staleReply, stockBack } from "./views.server";

export const PRODUCTION_CREATE_ACTION_NAME = "production.create";
const ACTION = "s.nb";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function title(req: Pick<BotRequest, "t">): string {
  return req.t("bot.stock.nb.title");
}

/** s:nb — початок; s:nb:v:<variantId> — обрано варіант; s:nb:nd — «Без дати». */
export async function newBatchVerb(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  requirePermission(req.actor, "production.manage");
  const [sub, value] = args;
  if (sub === undefined) {
    await setStateFor(req, { ns: STOCK_NS, step: STOCK_STEPS.nbFind, data: {} });
    return prompt(req, card(title(req), [esc(req.t("bot.stock.nb.ask"))]), req.t("bot.stock.search.placeholder"), { action: ACTION }, [[stockBack(req)]]);
  }
  if (sub === "v") {
    const id = uuidArg(value);
    return id ? chooseVariant(req, id) : staleReply(req, ACTION);
  }
  if (sub === "nd") {
    const st = req.link.state;
    if (!st || st.ns !== STOCK_NS || st.step !== STOCK_STEPS.nbDate) return staleReply(req, ACTION, "bot.stock.stateLost");
    return confirmNewBatch(req, String(st.data.variantId ?? ""), Number(st.data.quantity), null);
  }
  return staleReply(req, ACTION);
}

/** Текст у стані нової партії: запит товару / кількість / дата. */
export async function newBatchInput(req: BotRequest, state: ConversationState, text: string): Promise<BotReply> {
  requirePermission(req.actor, "production.manage");
  const t = req.t;
  switch (state.step) {
    case STOCK_STEPS.nbFind: {
      const terms = extractProductTerms(text);
      if (terms.length === 0) return prompt(req, card(title(req), [esc(t("bot.stock.nb.ask"))]), t("bot.stock.search.placeholder"), { action: ACTION, outcome: "invalid" }, [[stockBack(req)]]);
      return searchFlow(req, terms, {
        step: STOCK_STEPS.nbFind,
        action: ACTION,
        title: title(req),
        placeholder: t("bot.stock.search.placeholder"),
        route: (r) => stockRoute(SV.newBatch, "v", r.variantId),
        onSingle: (r) => chooseVariant(req, r.variantId),
        keepStateOnList: true,
        stateOnNone: true,
      });
    }
    case STOCK_STEPS.nbQty: {
      const variantId = String(state.data.variantId ?? "");
      const quantity = parseQuantity(text, { min: 1, max: PRODUCTION_LIMITS.quantity });
      if (quantity === null || !UUID_RE.test(variantId)) {
        return prompt(req, esc(t("bot.stock.badQty", { max: formatNumber(PRODUCTION_LIMITS.quantity, req.locale) })), t("bot.stock.qtyPlaceholder"), { action: ACTION, outcome: "invalid" }, [[stockBack(req)]]);
      }
      await setStateFor(req, { ns: STOCK_NS, step: STOCK_STEPS.nbDate, data: { variantId, quantity } });
      return prompt(req, card(title(req), [esc(t("bot.stock.nb.askDate"))]), t("bot.stock.nb.datePlaceholder"), { action: ACTION }, [
        [button(t("bot.stock.nb.noDate"), stockRoute(SV.newBatch, "nd"))],
        [stockBack(req)],
      ]);
    }
    case STOCK_STEPS.nbDate: {
      const date = parseDateInput(text, businessDate(req.ctx.now()));
      if (!date) {
        return prompt(req, esc(t("bot.stock.nb.badDate")), t("bot.stock.nb.datePlaceholder"), { action: ACTION, outcome: "invalid" }, [
          [button(t("bot.stock.nb.noDate"), stockRoute(SV.newBatch, "nd"))],
          [stockBack(req)],
        ]);
      }
      return confirmNewBatch(req, String(state.data.variantId ?? ""), Number(state.data.quantity), date);
    }
    default:
      await clearStateFor(req);
      return staleReply(req, ACTION, "bot.stock.stateLost");
  }
}

async function chooseVariant(req: BotRequest, variantId: string): Promise<BotReply> {
  const row = await stockRowByVariant(req.ctx, variantId);
  if (!row) return notFoundReply(req, ACTION);
  await setStateFor(req, { ns: STOCK_NS, step: STOCK_STEPS.nbQty, data: { variantId: row.variantId } });
  const item = variantLabel(row.productTitle, row.variantTitle, 80);
  return prompt(
    req,
    card(title(req), [esc(req.t("bot.stock.nb.askQty", { item, max: formatNumber(PRODUCTION_LIMITS.quantity, req.locale) }))]),
    req.t("bot.stock.qtyPlaceholder"),
    { action: ACTION },
    [[stockBack(req)]],
  );
}

async function confirmNewBatch(req: BotRequest, variantId: string, quantity: number, plannedReadyDate: string | null): Promise<BotReply> {
  if (!UUID_RE.test(variantId) || !Number.isSafeInteger(quantity) || quantity < 1) {
    await clearStateFor(req);
    return staleReply(req, ACTION, "bot.stock.stateLost");
  }
  const row = await stockRowByVariant(req.ctx, variantId);
  if (!row) return notFoundReply(req, ACTION);
  await clearStateFor(req);
  const t = req.t;
  const batchTitle = truncate(variantLabel(row.productTitle, row.variantTitle, PRODUCTION_LIMITS.title), PRODUCTION_LIMITS.title);
  return confirmationReply(req, {
    action: PRODUCTION_CREATE_ACTION_NAME,
    payload: { variantId: row.variantId, quantity, plannedReadyDate, title: batchTitle },
    html: card(t("bot.stock.nb.confirmTitle"), [
      kv(t("bot.stock.nb.product"), batchTitle),
      kv(t("bot.stock.nb.quantity"), formatNumber(quantity, req.locale)),
      kv(t("bot.stock.nb.date"), plannedReadyDate ? formatIsoDate(plannedReadyDate, req.locale) : null),
      esc(t("bot.stock.nb.confirmHint")),
    ]),
    journalAction: ACTION,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Дія після підтвердження
// ---------------------------------------------------------------------------------------------------------------

const payloadSchema = z
  .object({
    variantId: z.string().regex(UUID_RE),
    quantity: z.number().int().min(1).max(PRODUCTION_LIMITS.quantity),
    plannedReadyDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
    title: z.string().min(1).max(PRODUCTION_LIMITS.title),
  })
  .strict();
type NewBatchPayload = z.infer<typeof payloadSchema>;

/** Партія, створена ЦИМ підтвердженням (id у нотатці) цим самим актором; null — ще немає. */
async function batchOfConfirmation(ctx: ServiceContext, confirmationId: string): Promise<{ id: string; number: string } | null> {
  if (!UUID_RE.test(confirmationId)) return null;
  const [row] = await ctx.db
    .select({ id: productionBatches.id, number: productionBatches.number })
    .from(productionBatches)
    .where(and(eq(productionBatches.createdBy, ctx.actor.id), sql`${productionBatches.notes} like ${`%${confirmationId}%`}`))
    .limit(1);
  return row ?? null;
}

/**
 * «Створити партію» після підтвердження. async: false — див. заголовок модуля (createBatch без ключа ідемпотентності:
 * один запуск завдяки CAS підтвердження + перевірка нотатки з id підтвердження).
 */
export const PRODUCTION_CREATE_ACTION: ActionDefinition<NewBatchPayload> = {
  name: PRODUCTION_CREATE_ACTION_NAME,
  permissions: ["production.manage"],
  async: false,
  parse: (payload) => payloadSchema.parse(payload),
  execute: async (req) => {
    const t = req.t;
    const p = req.payload;
    const n = (v: number) => formatNumber(v, req.locale);
    const lines = (number: string) => [
      kv(t("bot.stock.nb.number"), number),
      kv(t("bot.stock.nb.product"), p.title),
      kv(t("bot.stock.nb.quantity"), n(p.quantity)),
      kv(t("bot.stock.nb.date"), p.plannedReadyDate ? formatIsoDate(p.plannedReadyDate, req.locale) : null),
    ];
    const buttons = (id: string) => [[button(t("bot.stock.btn.openBatch"), stockRoute(SV.batch, id))], [stockBack(req)]];
    const existing = await batchOfConfirmation(req.ctx, req.confirmationId);
    if (existing) {
      return {
        html: card(t("bot.stock.nb.created"), [...lines(existing.number), esc(t("bot.stock.nb.already"))]),
        buttons: buttons(existing.id),
        outcome: "ok",
        code: "already_created",
        targetType: "production_batch",
        targetId: existing.id,
      };
    }
    const created = await createBatch(req.ctx, {
      title: p.title,
      plannedReadyDate: p.plannedReadyDate,
      notes: t("bot.stock.nb.note", { id: req.confirmationId }),
      lines: [{ variantId: p.variantId, quantity: p.quantity }],
    });
    return {
      html: card(t("bot.stock.nb.created"), [...lines(created.number), esc(t("bot.stock.nb.createdHint"))]),
      buttons: buttons(created.batchId),
      outcome: "ok",
      code: "created",
      targetType: "production_batch",
      targetId: created.batchId,
    };
  },
};
