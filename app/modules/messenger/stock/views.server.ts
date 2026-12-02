/**
 * Етап 8 (S8-2B): спільні відповіді екранів складу (простір "s", docs/stage8-design.md §8.3): запит введення
 * (ForceReply), пошук позицій з вибором кнопками (залишки / нова партія / приймання), картка позиції.
 *
 * Картка позиції — getStockItemCard (той самий сервіс, що сторінка позиції складу): доступно = на складі − резерв,
 * резерв, брак, у виробництві, поріг і стан. БЕЗ собівартості (картка її й не повертає: лише валюту за замовчуванням,
 * яку бот не показує). Сервіс дозволів не перевіряє — requirePermission("warehouse.view") першим.
 */
import { can, requirePermission } from "~/domain/permissions";
import { formatNumber } from "~/lib/format";
import { getStockItemCard } from "~/modules/warehouse/stock.server";
import type { StockRow } from "~/modules/warehouse/stock.server";
import { MESSENGER_LIMITS, type MessengerOutcome } from "../constants";
import { describeTerms } from "../interpreter/products";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { button, card, esc, fitButtonRows, kv, layoutButtons, note, respond } from "../render";
import { clearStateFor, setStateFor } from "../state.server";
import type { BotReply, BotRequest, OutButton } from "../types";
import { STOCK_NS, SV, buttonLabel, stockRoute, variantLabel, type StockStep } from "./common";
import { searchStock } from "./search.server";

/** «⬅️ Склад». */
export function stockBack(req: Pick<BotRequest, "t">): OutButton {
  return { text: req.t("bot.stock.btn.back"), callback: encodeRoute(NS.stock, VERBS.entry) };
}

/** Нове повідомлення з полем відповіді (ForceReply) і, за потреби, кнопками. */
export function prompt(
  _req: Pick<BotRequest, "t">,
  html: string,
  placeholder: string,
  journal: { action: string; outcome?: MessengerOutcome },
  buttons: OutButton[][] = [],
): BotReply {
  return {
    actions: [{ kind: "message", html, forceReply: { placeholder }, ...(buttons.length > 0 ? { buttons } : {}) }],
    journal: note(journal.action, journal.outcome ?? "ok"),
  };
}

/** Коротка відповідь-відмова (кнопка застаріла / неповне введення): на натискання — спливаюче повідомлення. */
export function staleReply(req: BotRequest, action: string, key = "bot.core.stale"): BotReply {
  const text = req.t(key);
  if (req.event.kind === "callback") return { actions: [{ kind: "answer", callbackId: "", text, alert: true }], journal: note(action, "invalid") };
  return { actions: [{ kind: "message", html: esc(text) }], journal: note(action, "invalid") };
}

export function notFoundReply(req: BotRequest, action: string): BotReply {
  return respond(req, esc(req.t("bot.core.notFound")), [[stockBack(req)]], note(action, "not_found"));
}

export interface SearchFlow {
  /** Крок стану, у якому лишаємося, якщо нічого не знайдено (наступний текст — новий запит). */
  step: StockStep;
  /** Назва дії журналу. */
  action: string;
  /** Заголовок відповіді. */
  title: string;
  /** Підказка-запрошення ввести запит знову. */
  placeholder: string;
  /** Кнопка вибору знайденого варіанта. */
  route(row: StockRow): string;
  /** Рівно один збіг — одразу наступний крок. */
  onSingle(row: StockRow): Promise<BotReply>;
  /** Кілька збігів: лишити стан (потік триває) чи очистити (перегляд залишків). */
  keepStateOnList: boolean;
}

/** Пошук і вибір позиції: 0 — підказка (стан лишається), 1 — наступний крок, кілька — кнопки (≤ 10). */
export async function searchFlow(req: BotRequest, terms: readonly string[], flow: SearchFlow): Promise<BotReply> {
  const t = req.t;
  const query = describeTerms(terms, req.locale);
  const result = await searchStock(req.ctx, terms);
  if (result.rows.length === 0) {
    await setStateFor(req, { ns: STOCK_NS, step: flow.step, data: {} });
    return prompt(req, card(flow.title, [esc(t("bot.stock.search.none", { query }))]), flow.placeholder, { action: flow.action, outcome: "not_found" }, [[stockBack(req)]]);
  }
  if (result.rows.length === 1) {
    if (!flow.keepStateOnList && req.link.state?.ns === STOCK_NS) await clearStateFor(req);
    return flow.onSingle(result.rows[0]!);
  }
  if (flow.keepStateOnList) await setStateFor(req, { ns: STOCK_NS, step: flow.step, data: {} });
  else if (req.link.state?.ns === STOCK_NS) await clearStateFor(req);
  const shown = result.rows.slice(0, MESSENGER_LIMITS.listPageSize);
  const n = (v: number) => formatNumber(v, req.locale);
  const lines = [
    esc(t("bot.stock.search.found", { count: result.rows.length, query })),
    ...shown.map((r, i) => `${i + 1}. ${esc(t("bot.stock.line", { item: variantLabel(r.productTitle, r.variantTitle), available: n(r.available) }))}`),
    result.rows.length > shown.length ? esc(t("bot.stock.search.more", { shown: shown.length, total: result.rows.length })) : null,
    result.complete ? null : esc(t("bot.stock.search.partial", { count: n(result.scanned) })),
    esc(t("bot.stock.search.choose")),
  ];
  const buttons = shown.map((r, i) => button(buttonLabel(`${i + 1}. ${variantLabel(r.productTitle, r.variantTitle)}`), flow.route(r)));
  return {
    actions: [{ kind: "message", html: card(flow.title, lines), buttons: fitButtonRows([...layoutButtons(buttons, req.caps, 2), [stockBack(req)]], req.caps) }],
    journal: note(flow.action),
  };
}

/** Картка позиції складу (товар або матеріал) за id позиції обліку, варіанта чи матеріалу. */
export async function itemCardReply(req: BotRequest, id: string): Promise<BotReply> {
  requirePermission(req.actor, "warehouse.view");
  const c = await getStockItemCard(req.ctx.db, id);
  if (!c) return notFoundReply(req, "s.it");
  const t = req.t;
  const n = (v: number) => formatNumber(v, req.locale);
  const material = c.kind === "material";
  const title = material ? `${c.title} (${c.sku ?? "—"})` : variantLabel(c.title, c.variantTitle, 80);
  const lines = [
    material ? esc(t("bot.stock.item.material")) : null,
    !material && c.sku ? kv(t("bot.stock.item.sku"), c.sku) : null,
    !material && c.barcode ? kv(t("bot.stock.item.barcode"), c.barcode) : null,
    c.model ? kv(t("bot.stock.item.model"), c.model) : null,
    c.color ? kv(t("bot.stock.item.color"), c.color) : null,
    kv(t("bot.stock.item.available"), t("bot.stock.item.availableValue", { available: n(c.available), onHand: n(c.onHand), reserved: n(c.reserved) })),
    kv(t("bot.stock.item.defective"), n(c.defective)),
    material ? null : kv(t("bot.stock.item.inProduction"), n(c.inProduction)),
    kv(t("bot.stock.item.threshold"), c.lowStockThreshold === null ? t("bot.stock.item.thresholdDefault", { value: n(c.threshold) }) : n(c.threshold)),
    kv(t("bot.stock.item.status"), t(`stockLevel.${c.status}`)),
    c.status !== "ok" ? esc(t("bot.stock.item.attention")) : null,
    c.tracking ? kv(t("bot.stock.item.tracking"), t(`bot.stock.item.tracking.${c.tracking}`)) : null,
  ];
  const canReceive = can(req.actor, "warehouse.receive");
  const row: OutButton[] = [];
  if (!material && c.stockItemId) row.push(button(t("bot.stock.btn.reservations"), stockRoute(SV.reservations, c.stockItemId)));
  if (canReceive && !material && (c.sku || c.barcode) && c.variantId) row.push(button(t("bot.stock.btn.receiveItem"), stockRoute(SV.receive, "st", c.variantId)));
  if (canReceive && material && c.materialId) row.push(button(t("bot.stock.btn.receiveItem"), stockRoute(SV.receive, "m", c.materialId)));
  const target = c.stockItemId ? { type: material ? ("material" as const) : ("stock_item" as const), id: material && c.materialId ? c.materialId : c.stockItemId } : undefined;
  return respond(req, card(`📦 ${title}`, lines), [...(row.length ? [row] : []), [stockBack(req)]], note("s.it", "ok", target));
}

/** Кнопка «⬅️ До позиції». */
export function toItemButton(req: Pick<BotRequest, "t">, id: string): OutButton {
  return { text: req.t("bot.stock.btn.toItem"), callback: stockRoute(SV.item, id) };
}
