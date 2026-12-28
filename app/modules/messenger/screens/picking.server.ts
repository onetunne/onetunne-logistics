/**
 * Комплектація в Telegram (простір "pk", пріоритети власника 2026-12): працівник складу бачить замовлення до збору,
 * товари з фото, комплектацію й коробку і прямо в боті бере замовлення в роботу, підтверджує «Зібрано» й «Запаковано»,
 * повідомляє «Немає товару» чи іншу проблему. Ті самі сервіси, що й застосунок (modules/packing/picking.server.ts):
 * дозвіл packing.perform перевіряє СЕРВЕР на кожну дію; працівник, дата й час кожного кроку фіксуються там.
 *
 * - pk:m / pk:q[:p] — черга «До збору» (оплачені без накладної й черга пакування з накладною): по 10 рядків
 *   «#1001 · DE · 3 шт. · ⚡ · 🙋 Олена», кнопка рядка — картка. Без персональних даних.
 * - pk:c:<id>[:ph] — картка: товари (назва, варіант, артикул, кількість), комплектація, коробка, примітки й живий стан
 *   (хто взяв / зібрав / запакував — час за Києвом) з кнопками за станом: не взято — «Взяти»; узято мною — «Зібрано»,
 *   «Запаковано», «Немає товару», «Інша проблема», «Відмовитися»; запаковано — «✅ Запаковано <ім'я> <час>» без дій.
 *   «ph» — надіслати фото товарів (і картку під ними): альбом 2–10 фото (одне — окремим фото) без звуку, тим самим шляхом,
 *   що й картка-сповіщення (транспорт: відмова альбому → окремі фото із запасним завантаженням з CDN Shopify).
 * - pk:take:<id>[:o] — узяти (o — власник перехоплює в іншого працівника); друге натискання іншого працівника — «Уже в
 *   роботі: <ім'я>, <час>». pk:rel — відмовитися (у чергу). pk:pick — «Зібрано» (повтор нічого не змінює).
 * - pk:pack:<id> → підтвердження picking.pack (messenger_confirmations: списання матеріалів і зміна стану) → packPicking.
 * - pk:miss:<id>[:<позиція>|any[:n]] — вибір позиції → необов'язковий коментар (стан розмови «miss») або «Без
 *   коментаря» → проблема PICKING_ITEM_MISSING. pk:prob:<id>[:<причина>[:n]] — так само, PICKING_PROBLEM.
 * - pk:note:<id> — коментар покупця (персональні дані): лише telegram.personalData = on_request, новим повідомленням із
 *   protect і «🙈 Приховати»; off — відмова з поясненням.
 * Будь-яка кнопка розділу скасовує незавершене введення коментаря (ядро скасовує лише для інших розділів).
 *
 * Повторна обробка того самого оновлення (збій процесу посеред обробки — ядро обробляє повторну доставку знову):
 * «Взяти» / «Зібрано» / «Запаковано» — ідемпотентні сервіси (already_mine / already_picked / already_packed;
 * «Запаковано» — через підтвердження, повтор якого виконує ту саму дію знову лише після збою — confirm.server.ts); «Немає
 * товару» / «Інша проблема» — retrySince (BotRequest.redelivered): запис попередньої спроби не дублюється; коментар
 * (стан розмови) — проблема й очищення стану в ОДНІЙ транзакції (reportWithComment): або обидва, або жодне.
 */
import { z } from "zod";
import type { Db } from "~/db/client.server";
import { requirePermission } from "~/domain/permissions";
import { isShipped } from "~/domain/order-status";
import { isPickingProblemReason, MAX_PICKING_NOTE_LENGTH, PICKING_PROBLEM_REASONS, type PickingProblemReason } from "~/modules/packing/constants";
import { pickingPhotoUrl } from "~/modules/packing/picking-photo";
import {
  confirmPicked,
  loadCustomerNote,
  loadPickingCard,
  loadPickingState,
  listPickingQueue,
  packPicking,
  pickingActionsFor,
  pickingMaterialsPlan,
  pickingWeightNeeded,
  releasePicking,
  reportPickingMissing,
  reportPickingProblem,
  takePicking,
  type PickingCard,
  type PickingIssueResult,
  type PickingQueueRow,
  type PickingState,
} from "~/modules/packing/picking.server";
import { encodeRoute, NS, VERBS } from "../callbacks";
import { confirmationReply } from "../confirm.server";
import { describeError } from "../errors.server";
import { pickingCardPayload, pickingNoteCodes } from "../notifications/source-picking.server";
import { pickingItemLine, pickingNoteText, pickingPhotos } from "../notifications/render-picking";
import { statusLabel, countryText, uuidArg } from "../orders/view";
import {
  bold,
  button,
  card,
  esc,
  fitButtonRows,
  formatDateKyiv,
  hideButton,
  italic,
  kv,
  layoutButtons,
  menuButton,
  messageReply,
  note,
  pageLabel,
  pagerRow,
  parsePage,
  respond,
  truncate,
} from "../render";
import { clearStateFor, setStateFor } from "../state.server";
import type { ActionDefinition, BotReply, BotRequest, ConversationState, OutAction, OutButton, Screen, ScreenHandler } from "../types";
import { staleReply } from "./orders.server";

const ns = NS.picking;
const V = VERBS.picking;
/** Замовлень на сторінці черги (кнопки — по 2 у ряд: 5 рядків + сторінки + навігація ≤ 8). */
export const PICKING_BOT_PAGE_SIZE = 10;
/** Позицій у картці (решта — «… та ще N»; повний перелік — у застосунку). */
const CARD_ITEMS_SHOWN = 40;
/** Назва позиції на кнопці вибору «Немає товару». */
const ITEM_BUTTON_MAX = 32;
/** Аргумент позиції в кнопці: перші 8 шістнадцяткових символів id (повний uuid не вміщається в 64 байти). */
const LINE_ARG_RE = /^[0-9a-f]{8}$/;

export const PICKING_ACTION = { pack: "picking.pack" } as const;

const route = (verb: string, ...args: Array<string | number>) => encodeRoute(ns, verb, ...args);
const orderTarget = (id: string) => ({ type: "order" as const, id });

const queueButton = (req: Pick<BotRequest, "t">) => button(req.t("bot.picking.btn.queue"), route(V.queue));
const cardButton = (req: Pick<BotRequest, "t">, orderId: string) => button(req.t("bot.picking.btn.card"), route(V.card, orderId));

/** Навігація розділом скасовує незавершене введення коментаря (кроки «miss» / «prob» ставлять його заново). */
function nav(handler: ScreenHandler): ScreenHandler {
  return async (req, args) => {
    if (req.link.state?.ns === ns) await clearStateFor(req);
    return handler(req, args);
  };
}

/** Коротке сповіщення на натискання (на текстову команду відповідь-сповіщення ядро прибирає). */
function toast(text: string, alert = false): OutAction {
  return { kind: "answer", callbackId: "", text, ...(alert ? { alert: true } : {}) };
}

const when = (req: BotRequest, at: Date | null | undefined) => (at ? formatDateKyiv(at, req.locale) : "—");

// ---------------------------------------------------------------------------------------------------------------
// Черга
// ---------------------------------------------------------------------------------------------------------------

function queueRowText(req: BotRequest, r: PickingQueueRow): string {
  const t = req.t;
  const parts = [r.orderNumber, r.countryCode ?? "—", t("bot.picking.queue.units", { count: r.units })];
  if (r.priority === 2) parts.push("⚡");
  else if (r.priority === 1) parts.push("❗");
  if (r.stage === "after_waybill") parts.push(t("bot.picking.queue.waybill"));
  if (r.takenByMe) parts.push(t("bot.picking.queue.mine"));
  else if (r.takenByName) parts.push(t("bot.picking.queue.taken", { name: r.takenByName }));
  if (r.picked) parts.push(t("bot.picking.queue.picked"));
  if (r.shopifyLinesPending) parts.push("⏳");
  if (r.test) parts.push("🧪");
  return parts.join(" · ");
}

async function queue(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  if (args.length > 1) return staleReply(req, "pk.q");
  const t = req.t;
  const res = await listPickingQueue(req.ctx, { scope: "all", page: parsePage(args[0]) + 1, pageSize: PICKING_BOT_PAGE_SIZE });
  const page = res.page - 1;
  const label = pageLabel(t, page, res.pages);
  const rows = res.rows.map((r) => `• ${esc(queueRowText(req, r))}`);
  const html = card(t("bot.picking.title"), [
    esc([t("bot.picking.queue.total", { count: res.total }), label].filter(Boolean).join(" · ")),
    rows.length > 0 ? rows.join("\n") : esc(t("bot.picking.queue.empty")),
    rows.length > 0 ? italic(t("bot.picking.queue.hint")) : null,
  ]);
  const buttons: OutButton[][] = [
    ...layoutButtons(
      res.rows.map((r) => button(`${r.takenByMe ? "🙋 " : ""}${truncate(r.orderNumber, 20)} · ${t("bot.picking.queue.units", { count: r.units })}`, route(V.card, r.id))),
      req.caps,
      2,
    ),
    pagerRow(t, { ns, verb: V.queue }, page, res.pages),
    [menuButton(t)],
  ].filter((row) => row.length > 0);
  return respond(req, html, buttons, note("pk.q"));
}

// ---------------------------------------------------------------------------------------------------------------
// Картка
// ---------------------------------------------------------------------------------------------------------------

function isPacked(s: PickingState): boolean {
  return s.packed !== null || s.status === "packed";
}

function stateLines(req: BotRequest, s: PickingState): string[] {
  const t = req.t;
  if (isPacked(s)) {
    const name = s.packed?.name ?? "—";
    return [bold(t("bot.picking.state.packedDone", { name, time: when(req, s.packed?.at) }))];
  }
  const lines: string[] = [];
  if (s.taken && s.packingStatus === "in_progress") lines.push(esc(t("bot.picking.state.taken", { name: s.taken.name ?? "—", time: when(req, s.taken.at) })));
  else lines.push(esc(t("bot.picking.state.free")));
  if (s.picked) lines.push(esc(t("bot.picking.state.picked", { name: s.picked.name ?? "—", time: when(req, s.picked.at) })));
  if (!s.stage) lines.push(esc(t("bot.picking.state.unavailable", { status: statusLabel(t, s.status) })));
  return lines;
}

/** Текст картки: товари каталогу, комплектація, коробка, примітки й стан (без персональних даних). */
export function pickingCardHtml(req: BotRequest, c: PickingCard, s: PickingState): string {
  const t = req.t;
  const units = c.items.reduce((sum, i) => sum + i.quantity, 0);
  const notes = pickingNoteCodes(c);
  const lines: Array<string | null> = [
    c.country ? kv(t("bot.picking.card.country"), countryText(c.country, req.locale)) : null,
    kv(t("bot.picking.card.status"), statusLabel(t, c.status)),
    s.stage ? kv(t("bot.picking.card.stage"), t(`bot.picking.stage.${s.stage}`)) : null,
    ...(["urgent", "high_priority"] as const).filter((n) => notes.includes(n)).map((n) => esc(pickingNoteText(t, n))),
    c.test ? esc(t("bot.picking.card.test")) : null,
    s.resetByShopifyAt ? bold(t("bot.picking.state.reset", { time: when(req, s.resetByShopifyAt) })) : null,
    "",
    bold(t("bot.picking.card.items", { count: units })),
    ...c.items.slice(0, CARD_ITEMS_SHOWN).map((item, i) => pickingItemLine(t, item, i)),
    c.items.length > CARD_ITEMS_SHOWN ? esc(t("bot.picking.card.moreItems", { count: c.items.length - CARD_ITEMS_SHOWN })) : null,
    c.items.length === 0 ? esc(t("bot.picking.card.noItems")) : null,
  ];
  if (c.kit.length > 0) {
    lines.push("", bold(t("bot.picking.card.kit")));
    for (const k of c.kit) lines.push(`• ${esc(truncate(k.name, 80))} — ${bold(t("bot.picking.card.qty", { count: k.quantity }))}`);
  }
  lines.push("", c.box ? `${esc(t("bot.picking.card.boxLabel"))}: ${bold(c.box.name)}` : esc(t("bot.picking.card.noBox")));
  for (const n of ["box_by_weight_only", "no_box_fits"] as const) if (notes.includes(n)) lines.push(esc(pickingNoteText(t, n)));
  for (const n of ["customer_note", "shopify_lines_pending"] as const) if (notes.includes(n)) lines.push(esc(pickingNoteText(t, n)));
  lines.push("", bold(t("bot.picking.state.title")), ...stateLines(req, s));
  // Порожній рядок — роздільник блоків (card() їх пропускає, тому збираємо тут).
  return [bold(t("bot.picking.order.title", { order: c.orderNumber })), ...lines.filter((l): l is string => l !== null)].join("\n").replace(/\n{3,}/g, "\n\n");
}

/** Кнопки картки за станом і дозволами (сервер однаково перевіряє кожну дію). */
export function pickingCardButtons(req: BotRequest, c: PickingCard, s: PickingState): OutButton[][] {
  const t = req.t;
  const id = c.orderId;
  const nav: OutButton[] = [queueButton(req), menuButton(t)];
  if (isPacked(s)) return [nav];
  const a = pickingActionsFor(req.actor, s);
  const rows: OutButton[][] = [];
  if (a.take) rows.push([button(t("bot.picking.btn.take"), route(V.take, id))]);
  if (a.takeOver) rows.push([button(t("bot.picking.btn.takeOver"), route(V.take, id, "o"))]);
  const work: OutButton[] = [];
  if (a.pick) work.push(button(t("bot.picking.btn.picked"), route(V.picked, id)));
  if (a.pack) work.push(button(t("bot.picking.btn.packed"), route(V.packed, id)));
  if (work.length > 0) rows.push(work);
  if (a.takenByMe && a.report) rows.push([button(t("bot.picking.btn.missing"), route(V.missing, id)), button(t("bot.picking.btn.problem"), route(V.problem, id))]);
  if (a.release) rows.push([button(t("bot.picking.btn.release"), route(V.release, id))]);
  const extra: OutButton[] = [];
  if (c.hasCustomerNote) extra.push(button(t("bot.picking.btn.note"), route(V.note, id)));
  // Фото — лише ті, що Telegram може завантажити за адресою (https; відносні демо-зображення — ні).
  if (c.items.some((i) => pickingPhotoUrl(i.imageUrl) !== null)) extra.push(button(t("bot.picking.btn.photos"), route(V.card, id, "ph")));
  if (extra.length > 0) rows.push(extra);
  rows.push(nav);
  return rows;
}

async function loadView(req: BotRequest, orderId: string): Promise<{ c: PickingCard; s: PickingState }> {
  requirePermission(req.actor, "packing.perform");
  const [c, s] = await Promise.all([loadPickingCard(req.ctx.db, orderId), loadPickingState(req.ctx.db, orderId)]);
  return { c, s };
}

/** Картка (редагування повідомлення з кнопкою або нове) з необов'язковим сповіщенням на натискання. */
async function showCard(req: BotRequest, orderId: string, action: string, opts: { toast?: OutAction; outcome?: "ok" | "refused" } = {}): Promise<BotReply> {
  const { c, s } = await loadView(req, orderId);
  const reply = respond(req, pickingCardHtml(req, c, s), pickingCardButtons(req, c, s), note(action, opts.outcome ?? "ok", orderTarget(orderId)));
  return opts.toast ? { ...reply, actions: [opts.toast, ...reply.actions] } : reply;
}

async function cardScreen(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length > 2 || (args.length === 2 && args[1] !== "ph")) return staleReply(req, "pk.c");
  if (args[1] !== "ph") return showCard(req, orderId, "pk.c");
  // Фото товарів (Telegram завантажує за адресою https) і картка під ними — новим повідомленням.
  const { c, s } = await loadView(req, orderId);
  const payload = pickingCardPayload(c);
  const photos = payload ? pickingPhotos(req.t, payload.items) : [];
  if (photos.length === 0) return { actions: [toast(req.t("bot.picking.toast.noPhotos"))], journal: note("pk.ph", "ok", orderTarget(orderId)) };
  const rows = fitButtonRows(pickingCardButtons(req, c, s), req.caps);
  const album: OutAction = { kind: "album", photos: photos.map((p) => ({ url: p.url, caption: p.caption })), silent: true };
  return {
    actions: [toast(req.t("bot.picking.toast.photos")), album, { kind: "message", html: pickingCardHtml(req, c, s), buttons: rows }],
    journal: note("pk.ph", "ok", orderTarget(orderId)),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Взяти / відмовитися / зібрано
// ---------------------------------------------------------------------------------------------------------------

async function take(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length > 2 || (args.length === 2 && args[1] !== "o")) return staleReply(req, "pk.take");
  const t = req.t;
  const r = await takePicking(req.ctx, orderId, { takeOver: args[1] === "o", via: "telegram" });
  switch (r.kind) {
    case "taken":
      return showCard(req, orderId, "pk.take", { toast: toast(t("bot.picking.toast.taken")) });
    case "already_mine":
      return showCard(req, orderId, "pk.take", { toast: toast(t("bot.picking.toast.alreadyMine")) });
    case "taken_over":
      return showCard(req, orderId, "pk.take", { toast: toast(t("bot.picking.toast.takenOver", { name: r.previousName ?? "—" })) });
    case "taken_by_other":
      return showCard(req, orderId, "pk.take", {
        toast: toast(t("bot.picking.toast.takenByOther", { name: r.name ?? "—", time: when(req, r.at) }), true),
        outcome: "refused",
      });
    case "already_packed":
      return showCard(req, orderId, "pk.take", {
        toast: toast(t("bot.picking.toast.alreadyPacked", { name: r.name ?? "—", time: when(req, r.at) }), true),
        outcome: "refused",
      });
  }
}

async function release(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length !== 1) return staleReply(req, "pk.rel");
  const r = await releasePicking(req.ctx, orderId, { via: "telegram" });
  return r.kind === "released"
    ? showCard(req, orderId, "pk.rel", { toast: toast(req.t("bot.picking.toast.released")) })
    : showCard(req, orderId, "pk.rel", { toast: toast(req.t("bot.picking.toast.notTaken")), outcome: "refused" });
}

async function picked(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length !== 1) return staleReply(req, "pk.pick");
  const t = req.t;
  const r = await confirmPicked(req.ctx, orderId, { via: "telegram" });
  return r.kind === "picked"
    ? showCard(req, orderId, "pk.pick", { toast: toast(t("bot.picking.toast.picked")) })
    : showCard(req, orderId, "pk.pick", { toast: toast(t("bot.picking.toast.alreadyPicked", { name: r.name ?? "—", time: when(req, r.at) })) });
}

// ---------------------------------------------------------------------------------------------------------------
// Запаковано (підтвердження picking.pack)
// ---------------------------------------------------------------------------------------------------------------

async function pack(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length !== 1) return staleReply(req, "pk.pack");
  const t = req.t;
  const { c, s } = await loadView(req, orderId);
  if (isPacked(s)) {
    return showCard(req, orderId, "pk.pack", {
      toast: toast(t("bot.picking.toast.alreadyPacked", { name: s.packed?.name ?? "—", time: when(req, s.packed?.at) }), true),
      outcome: "refused",
    });
  }
  const a = pickingActionsFor(req.actor, s);
  if (!a.pack) {
    const text = s.taken && s.packingStatus === "in_progress"
      ? t("bot.picking.toast.takenByOther", { name: s.taken.name ?? "—", time: when(req, s.taken.at) })
      : t(s.stage ? "packing.error.notTaken" : "bot.picking.state.unavailable", { status: statusLabel(t, s.status) });
    return showCard(req, orderId, "pk.pack", { toast: toast(text, true), outcome: "refused" });
  }
  const plan = await pickingMaterialsPlan(req.ctx.db, orderId);
  const beforeWaybill = s.stage === "before_waybill";
  // Вагу в Telegram не вводять — картка попереджає, що без неї накладну не створять, і каже, де її записати.
  const weightNeeded = beforeWaybill && (await pickingWeightNeeded(req.ctx.db, orderId));
  const materials = plan.lines.map((l) => `• ${esc(truncate(l.name, 80))} — ${bold(t("bot.picking.card.qty", { count: l.required }))}`);
  return confirmationReply(req, {
    action: PICKING_ACTION.pack,
    payload: { orderId, materialsKey: plan.key },
    html: card(t("bot.picking.pack.confirmTitle", { order: c.orderNumber }), [
      c.box ? kv(t("bot.picking.card.boxLabel"), c.box.name) : esc(t("bot.picking.card.noBox")),
      materials.length > 0 ? `${bold(t("bot.picking.pack.materials"))}\n${materials.join("\n")}` : esc(t("bot.picking.pack.noMaterials")),
      s.picked ? null : esc(t("bot.picking.pack.notPicked")),
      beforeWaybill ? esc(t("bot.picking.pack.beforeWaybill")) : null,
      weightNeeded ? bold(t("bot.picking.pack.weightNeeded")) : null,
    ]),
    journalAction: "pk.pack",
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const packPayload = z.object({ orderId: z.string().regex(UUID_RE), materialsKey: z.string().max(4000) }).strict();

/** «Запаковано» після підтвердження: packPicking від імені поточного актора (права — знову в сервісі). */
export const PICKING_PACK_ACTION: ActionDefinition<z.infer<typeof packPayload>> = {
  name: PICKING_ACTION.pack,
  permissions: ["packing.perform"],
  async: false,
  parse: (p) => packPayload.parse(p),
  execute: async (req) => {
    const t = req.t;
    const { orderId, materialsKey } = req.payload;
    const target = { targetType: "order" as const, targetId: orderId };
    const buttons: OutButton[][] = [[cardButton(req, orderId), queueButton(req)]];
    try {
      const r = await packPicking(req.ctx, orderId, { expectedMaterials: materialsKey, via: "telegram" });
      const s = await loadPickingState(req.ctx.db, orderId);
      const name = s.packed?.name ?? req.actor.displayName;
      if (r.kind === "already_packed") {
        return { html: esc(t("bot.picking.pack.already", { name: r.name ?? name, time: formatDateKyiv(r.at ?? s.packed?.at, req.locale) })), buttons, outcome: "ok", code: "already_packed", ...target };
      }
      return {
        html: card(t("bot.picking.pack.done", { order: s.orderNumber }), [
          esc(t("bot.picking.state.packedDone", { name, time: formatDateKyiv(s.packed?.at ?? req.ctx.now(), req.locale) })),
          r.materials.totalShortage > 0 ? esc(t("bot.picking.pack.shortage", { count: r.materials.totalShortage })) : null,
          r.stage === "before_waybill" ? esc(t("bot.picking.pack.doneBeforeWaybill")) : null,
          r.weightNeeded ? bold(t("bot.picking.pack.weightNeeded")) : null,
        ]),
        buttons,
        outcome: "ok",
        code: "packed",
        ...target,
      };
    } catch (e) {
      const d = describeError(e, t, req.locale, "messenger.picking_pack_failed");
      return { html: esc(d.text), buttons, outcome: d.outcome, code: d.code, ...target };
    }
  },
};

// ---------------------------------------------------------------------------------------------------------------
// Немає товару / інша проблема (необов'язковий коментар — стан розмови)
// ---------------------------------------------------------------------------------------------------------------

/** Аргумент позиції в кнопці (перші 8 символів id). */
const lineArgOf = (lineId: string) => lineId.slice(0, 8).toLowerCase();

/** Позиція за аргументом кнопки (перші 8 символів id); any — кілька / не з переліку; інакше undefined (застаріла). */
function lineFromArg(c: PickingCard, arg: string): PickingCard["items"][number] | null | undefined {
  if (arg === "any") return null;
  if (!LINE_ARG_RE.test(arg)) return undefined;
  const found = c.items.filter((i) => i.lineId.toLowerCase().startsWith(arg));
  return found.length === 1 ? found[0] : undefined;
}

function commentPrompt(req: BotRequest, title: string, intro: string, skipRoute: string, orderId: string): BotReply {
  const t = req.t;
  return {
    actions: [
      {
        kind: "message",
        html: card(title, [esc(intro), esc(t("bot.picking.comment.prompt", { max: MAX_PICKING_NOTE_LENGTH }))]),
        forceReply: { placeholder: t("bot.picking.comment.placeholder") },
        buttons: [[button(t("bot.picking.comment.skip"), skipRoute), button(t("bot.picking.comment.cancel"), route(V.card, orderId))]],
      },
    ],
    journal: note("pk.comment", "ok", orderTarget(orderId)),
  };
}

function reportedText(req: BotRequest, base: string, r: PickingIssueResult, withNote: boolean): string {
  const t = req.t;
  return [esc(base), r.kind === "repeated" ? esc(t("bot.picking.report.repeated")) : null, withNote ? esc(t("bot.picking.report.noteSaved")) : null]
    .filter((x): x is string => x !== null)
    .join("\n");
}

const itemLabel = (item: Pick<PickingCard["items"][number], "title" | "variant">) => (item.variant ? `${item.title} — ${item.variant}` : item.title);

/** Що повідомляє працівник: «Немає товару» (позиція або будь-яка) чи «Інша проблема» (причина); коментар — необов'язковий. */
type PickingReport =
  | { kind: "missing"; lineId: string | null; comment: string | null }
  | { kind: "problem"; reason: PickingProblemReason; comment: string | null };

/** Запис проблеми сервісом (retrySince — повторна обробка того самого оновлення не дублює запис). */
function writeReport(req: BotRequest, orderId: string, r: PickingReport): Promise<PickingIssueResult> {
  const common = { note: r.comment, via: "telegram" as const, retrySince: req.redelivered?.since ?? null };
  return r.kind === "missing"
    ? reportPickingMissing(req.ctx, orderId, { lineId: r.lineId, ...common })
    : reportPickingProblem(req.ctx, orderId, { reason: r.reason, ...common });
}

/** Відповідь після запису — окремим читанням (не в транзакції запису: картка читається паралельними запитами). */
async function reportedHtml(req: BotRequest, orderId: string, r: PickingReport, result: PickingIssueResult): Promise<string> {
  const t = req.t;
  const c = await loadPickingCard(req.ctx.db, orderId);
  const withNote = r.comment !== null && r.comment.trim() !== "";
  if (r.kind === "missing") {
    const item = r.lineId ? c.items.find((i) => i.lineId === r.lineId) : null;
    const base = item ? t("bot.picking.missing.done", { item: itemLabel(item) }) : t("bot.picking.missing.doneAny");
    return card(t("bot.picking.missing.title", { order: c.orderNumber }), [reportedText(req, base, result, withNote)]);
  }
  const base = t("bot.picking.problem.done", { reason: t(`bot.picking.reason.${r.reason}`) });
  return card(t("bot.picking.problem.title", { order: c.orderNumber }), [reportedText(req, base, result, withNote)]);
}

/** «Без коментаря»: запис, потім відповідь. */
async function reportNow(req: BotRequest, orderId: string, r: PickingReport): Promise<string> {
  return reportedHtml(req, orderId, r, await writeReport(req, orderId, r));
}

/** Чи можна ще повідомляти про комплектацію замовлення (не скасоване й не передане перевізнику). */
function reportRefusal(req: BotRequest, s: PickingState): string | null {
  if (s.status === "cancelled" || isShipped(s.status)) return req.t("bot.picking.state.unavailable", { status: statusLabel(req.t, s.status) });
  return null;
}

async function missing(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length > 3 || (args.length === 3 && args[2] !== "n")) return staleReply(req, "pk.miss");
  const t = req.t;
  const { c, s } = await loadView(req, orderId);
  const refusal = reportRefusal(req, s);
  if (refusal) return showCard(req, orderId, "pk.miss", { toast: toast(refusal, true), outcome: "refused" });
  const title = t("bot.picking.missing.title", { order: c.orderNumber });
  if (args.length === 1) {
    // Кнопка на позицію (решта — «Кілька товарів / інше», якщо позицій більше, ніж уміщує канал).
    const items = c.items.map((item, i) => button(`${i + 1}. ${truncate(itemLabel(item), ITEM_BUTTON_MAX)}`, route(V.missing, orderId, lineArgOf(item.lineId))));
    const itemRows = Math.max(1, req.caps.maxButtonRows - 2);
    const rows = [
      ...layoutButtons(items, { ...req.caps, maxButtonRows: itemRows }, items.length <= itemRows ? 1 : 2),
      [button(t("bot.picking.missing.any"), route(V.missing, orderId, "any"))],
      [cardButton(req, orderId)],
    ];
    return respond(req, card(title, [esc(t("bot.picking.missing.choose"))]), rows, note("pk.miss", "ok", orderTarget(orderId)));
  }
  const line = lineFromArg(c, args[1]!);
  if (line === undefined) return staleReply(req, "pk.miss");
  const lineArg = line ? lineArgOf(line.lineId) : "any";
  if (args.length === 3) {
    const html = await reportNow(req, orderId, { kind: "missing", lineId: line?.lineId ?? null, comment: null });
    return respond(req, html, [[cardButton(req, orderId), queueButton(req)]], note("pk.miss", "ok", orderTarget(orderId)));
  }
  await setStateFor(req, { ns, step: "miss", data: { orderId, lineId: line?.lineId ?? null } });
  const intro = line ? t("bot.picking.missing.chosen", { item: itemLabel(line) }) : t("bot.picking.missing.chosenAny");
  return commentPrompt(req, title, intro, route(V.missing, orderId, lineArg, "n"), orderId);
}

async function problem(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length > 3 || (args.length === 3 && args[2] !== "n")) return staleReply(req, "pk.prob");
  const t = req.t;
  const { c, s } = await loadView(req, orderId);
  const refusal = reportRefusal(req, s);
  if (refusal) return showCard(req, orderId, "pk.prob", { toast: toast(refusal, true), outcome: "refused" });
  const title = t("bot.picking.problem.title", { order: c.orderNumber });
  if (args.length === 1) {
    const reasons = PICKING_PROBLEM_REASONS.map((r) => button(t(`bot.picking.reason.${r}`), route(V.problem, orderId, r)));
    return respond(req, card(title, [esc(t("bot.picking.problem.choose"))]), [...layoutButtons(reasons, req.caps, 2), [cardButton(req, orderId)]], note("pk.prob", "ok", orderTarget(orderId)));
  }
  const reason = args[1];
  if (!isPickingProblemReason(reason)) return staleReply(req, "pk.prob");
  if (args.length === 3) {
    const html = await reportNow(req, orderId, { kind: "problem", reason, comment: null });
    return respond(req, html, [[cardButton(req, orderId), queueButton(req)]], note("pk.prob", "ok", orderTarget(orderId)));
  }
  await setStateFor(req, { ns, step: "prob", data: { orderId, reason } });
  return commentPrompt(req, title, t("bot.picking.problem.chosen", { reason: t(`bot.picking.reason.${reason}`) }), route(V.problem, orderId, reason, "n"), orderId);
}

/**
 * Проблема з коментарем і очищення стану розмови — в ОДНІЙ транзакції (сервіс — у вкладеній, savepoint): збій процесу
 * посеред обробки не губить коментар (повторна доставка того самого оновлення знову бачить стан) і не дублює його (після
 * фіксації стану вже немає). Відмова сервісу (стан замовлення тощо) стан однаково очищує — працівник не застрягає в
 * кроці коментаря. Відповідь будується ПІСЛЯ фіксації (reportedHtml): у транзакції — лише послідовні запити. Збій між
 * фіксацією й завершенням журналу: повтор бачить уже очищений стан — текст обробляється як звичайна фраза (проблема вже
 * записана, другого запису немає).
 */
async function reportWithComment(req: BotRequest, orderId: string, r: PickingReport): Promise<string> {
  let result: PickingIssueResult;
  try {
    result = await req.ctx.db.transaction(async (tx) => {
      const scoped: BotRequest = { ...req, ctx: { ...req.ctx, db: tx as unknown as Db } };
      await clearStateFor(scoped);
      return writeReport(scoped, orderId, r);
    });
  } catch (e) {
    await clearStateFor(req);
    throw e;
  }
  return reportedHtml(req, orderId, r, result);
}

/** Коментар (текст) для кроку «miss» / «prob» → проблема з коментарем. */
async function onStateInput(req: BotRequest, state: ConversationState, text: string): Promise<BotReply> {
  const t = req.t;
  const orderId = typeof state.data.orderId === "string" ? uuidArg(state.data.orderId) : null;
  const stale = async () => {
    await clearStateFor(req);
    return { actions: [{ kind: "message" as const, html: esc(t("bot.core.stale")) }], journal: note("pk.input", "invalid") };
  };
  if (!orderId) return stale();
  const comment = text.trim();
  const buttons = [[cardButton(req, orderId), queueButton(req)]];
  if (state.step === "miss") {
    const lineId = state.data.lineId;
    if (lineId !== null && (typeof lineId !== "string" || !uuidArg(lineId))) return stale();
    const html = await reportWithComment(req, orderId, { kind: "missing", lineId, comment });
    return messageReply(html, note("pk.input", "ok", orderTarget(orderId)), { buttons });
  }
  if (state.step === "prob") {
    const reason = state.data.reason;
    if (!isPickingProblemReason(reason)) return stale();
    const html = await reportWithComment(req, orderId, { kind: "problem", reason, comment });
    return messageReply(html, note("pk.input", "ok", orderTarget(orderId)), { buttons });
  }
  return stale();
}

// ---------------------------------------------------------------------------------------------------------------
// Коментар покупця (персональні дані — лише on_request)
// ---------------------------------------------------------------------------------------------------------------

async function customerNote(req: BotRequest, args: readonly string[]): Promise<BotReply> {
  const orderId = uuidArg(args[0]);
  if (!orderId || args.length !== 1) return staleReply(req, "pk.note");
  const t = req.t;
  if (req.policy.personalData === "off") {
    requirePermission(req.actor, "packing.perform");
    return { actions: [toast(t("bot.picking.customerNote.off"), true)], journal: note("pk.note", "refused", orderTarget(orderId)) };
  }
  const n = await loadCustomerNote(req.ctx, orderId);
  if (!n.note) return { actions: [toast(t("bot.picking.customerNote.none"))], journal: note("pk.note", "ok", orderTarget(orderId)) };
  return messageReply(
    card(t("bot.picking.customerNote.title", { order: n.orderNumber }), [esc(n.note), italic(t("bot.picking.customerNote.hint"))]),
    note("pk.note", "ok", orderTarget(orderId)),
    { buttons: [[hideButton(t)]], protect: true },
  );
}

export const PICKING_SCREEN: Screen = {
  ns,
  requiredAny: ["packing.perform"],
  verbs: {
    [VERBS.entry]: nav((req) => queue(req, [])),
    [V.queue]: nav(queue),
    [V.card]: nav(cardScreen),
    [V.take]: nav(take),
    [V.release]: nav(release),
    [V.picked]: nav(picked),
    [V.packed]: nav(pack),
    [V.missing]: nav(missing),
    [V.problem]: nav(problem),
    [V.note]: nav(customerNote),
  },
  onStateInput,
  // Коментар — значення, яке вводить людина: увесь текст отримує цей екран (номер чи фраза — теж коментар).
  stateInputKind: () => "value",
};

export const SCREENS: Screen[] = [PICKING_SCREEN];
// Реєстр дій зберігає їх без типу payload (той самий прийом, що erased у orders/actions.server.ts).
export const ACTIONS: ActionDefinition[] = [PICKING_PACK_ACTION as unknown as ActionDefinition];
