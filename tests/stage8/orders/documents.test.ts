/**
 * Етап 8 (S8-2A): відстеження й документи в боті (docs/stage8-design.md §5.6, §8.2, §8.4) — через справжнє ядро й
 * симулятор (PGlite; PostgreSQL — з TEST_DATABASE_URL), тестовий перевізник демо:
 * - відстеження: стан, події (вільний текст перевізника — лише при on_request і тоді НОВИМ повідомленням із protect і
 *   «Приховати»; фінальний огляд, B2), «Оновити» (демо — «не підтримує»; перевізник із відстеженням — підсумок у
 *   повідомленні про хід, подробиці — окремим захищеним повідомленням);
 * - документи замовлення: етикетка тестового перевізника (PDF, protect), власний PDF-інвойс (кирилиця — DejaVu,
 *   перевірка pdf-lib і карти ToUnicode) — і для замовлення без накладної (E5), personalData = off → лише пояснення (і
 *   екран, і сама дія);
 * - документи черги пакування: без номера частини — ЛИШЕ перегляд (кількість замовлень і частин, попередження про
 *   персональні дані, кнопка «📤 Надіслати»; згадка в однині / питання — «не зрозумів»; B1 / C2); частинами: інвойси
 *   (один PDF на частину ≤ 50), етикетки (mergeCarrierLabels ≤ 25, пропущені — з причиною), «Наступні частини», межа
 *   розміру файлу каналу.
 */
import { and, eq, inArray } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { messengerConfirmations, messengerJournal, orders, shipments, shipmentTrackingEvents } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { createCarrierRegistry } from "~/integrations/carriers";
import type { CarrierAdapter, CarrierCapabilities, CreatedShipment, LookupResult, TrackingSnapshot } from "~/integrations/carriers/types";
import { makeT } from "~/i18n";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { createWaybill } from "~/modules/shipments/waybill.server";
import { BULK_INVOICES_ACTION, SEND_DOCUMENT_ACTION, idsOfPart } from "~/modules/messenger/orders/documents.server";
import { SIMULATOR_CAPS } from "~/modules/messenger/simulator/transport.server";
import type { ActionRequest, LinkView } from "~/modules/messenger/types";
import { createTestEnv, type TestEnv } from "../../helpers";
import { DEMO_OWNER, DEMO_STAFF, setPolicy } from "../core/helpers";
import { buttonTexts, buttonsOf, harness, pdfStreams, plain, toUnicodeHas, type BotChat, type OrdersHarness, type SimOut } from "./helpers";

const docBytes = (m: SimOut) => new Uint8Array(Buffer.from(m.data ?? "", "base64"));
const T_UK = makeT("uk");

/** Вигаданий перевізник із відстеженням (у демо тестовий перевізник статусів через API не віддає). */
class FictionalTrackingCarrier implements CarrierAdapter {
  /** null — перевізник поки не знає накладної. */
  answer: Partial<TrackingSnapshot> | null = {};
  readonly code = "trk";
  readonly displayName = "Fictional tracking carrier";
  readonly mode = "test" as const;
  readonly capabilities: CarrierCapabilities = {
    rates: false,
    availability: false,
    createShipment: false,
    updateShipment: false,
    cancelShipment: false,
    documents: false,
    tracking: true,
    returns: false,
    findByReference: false,
    referenceLookupAuthoritative: false,
  };
  async createShipment(): Promise<CreatedShipment> {
    throw new Error("not used");
  }
  async findShipmentByReference(): Promise<LookupResult> {
    return { found: false, authoritative: false };
  }
  async cancelShipment() {
    return { cancelled: false };
  }
  async getTracking(numbers: string[]): Promise<TrackingSnapshot[]> {
    const answer = this.answer;
    if (!answer) return [];
    return numbers.map((n) => ({
      waybillNumber: n,
      status: "created" as const,
      carrierStatusCode: "1",
      carrierStatusText: "Fictional pickup branch 7",
      statusAt: new Date("2026-12-01T10:00:00Z"),
      events: [{ status: "created" as const, code: "1", occurredAt: new Date("2026-12-01T10:00:00Z"), location: "Fictional city, branch 7", description: "Fictional parcel registered" }],
      ...answer,
    }));
  }
}

describe("bot tracking and documents", () => {
  let env: TestEnv;
  let h: OrdersHarness;
  let owner: BotChat;
  let staff: BotChat;
  let queueIds: string[] = [];

  const activeShipment = async (number: string) => {
    const [row] = await env.handle.db
      .select()
      .from(shipments)
      .where(and(eq(shipments.orderId, await env.orderId(number)), inArray(shipments.status, ["creating", "created", "unknown"])));
    return row!;
  };

  beforeAll(async () => {
    env = await createTestEnv();
    h = harness(env);
    owner = await h.link(DEMO_OWNER, "sim-doc-owner");
    staff = await h.link(DEMO_STAFF, "sim-doc-staff");
    // Черга пакування: #0998 (історія демо) + накладні тестового перевізника для чистих замовлень.
    const sys = env.ctx(SYSTEM_ACTOR);
    for (const n of ["#1001", "#1009", "#1011"]) {
      const id = await env.orderId(n);
      await validateOrderById(sys, id, "manual");
      const r = await createWaybill(sys, id, { source: "manual" });
      expect(r.kind).toBe("created");
    }
    queueIds = await Promise.all(["#0998", "#1001", "#1009", "#1011"].map((n) => env.orderId(n)));
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    h.time.advance(61_000);
    await setPolicy(env, { personalData: "on_request" });
  });

  it("tracking: status, waybill, last check, 5 latest events with carrier text only on request; «Refresh» in demo → not supported", async () => {
    const s = await activeShipment("#1001");
    await env.handle.db.update(shipments).set({ trackingStatus: "in_transit", carrierStatusText: "Fictional depot scan", lastTrackedAt: new Date() }).where(eq(shipments.id, s.id));
    const base = Date.now() - 10 * 3600_000;
    await env.handle.db.insert(shipmentTrackingEvents).values(
      Array.from({ length: 7 }, (_, i) => ({
        shipmentId: s.id,
        status: i === 6 ? "in_transit" : "accepted",
        code: `E${i}`,
        occurredAt: new Date(base + i * 3600_000),
        location: `Fictional hub ${i}`,
        description: `Fictional event ${i}`,
      })),
    );
    await owner.tap(`w:trk:${await env.orderId("#1001")}`, null);
    let m = await owner.latest();
    let text = plain(m.html);
    expect(text).toContain("📡 Відстеження #1001");
    expect(text).toContain("Статус відстеження: У дорозі");
    expect(text).toContain(`Накладна: Створена · ${s.waybillNumber}`);
    expect(text).toContain("Статус перевізника: Fictional depot scan");
    expect(text).toContain("Fictional event 6");
    expect(text).toContain("Fictional hub 6");
    expect(text).not.toContain("Fictional event 1"); // лише 5 останніх
    expect(text.match(/^• /gm)).toHaveLength(5);
    expect(buttonsOf(m)).toEqual(expect.arrayContaining([["🔄 Оновити", `w:trf:${s.id}`]]));
    // Подробиці перевізника (місце подій — відділення одержувача, повний номер) — захищене повідомлення з «Приховати».
    expect(m.protect).toBe(true);
    expect(buttonsOf(m)).toEqual(expect.arrayContaining([["🙈 Приховати", "m:hide"]]));
    expect(text).toContain("пересилання заборонено");
    // Натискання з картки (є id повідомлення) — однаково НОВЕ повідомлення: картка не стає захищеною копією.
    const card = await owner.tap(`o:c:${await env.orderId("#1001")}`, null);
    expect(card.outcome).toBe("ok");
    const cardMessage = await owner.latest();
    const before = await owner.mark();
    await owner.tap(`w:trk:${await env.orderId("#1001")}`, cardMessage.messageId);
    const fresh = (await owner.since(before)).filter((x) => x.kind === "message");
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.protect).toBe(true);
    expect(fresh[0]!.messageId).not.toBe(cardMessage.messageId);
    await owner.tap("m:hide", fresh[0]!.messageId);
    expect((await owner.message(fresh[0]!.messageId)).deleted).toBe(true);

    await setPolicy(env, { personalData: "off" });
    await owner.tap(`w:trk:${await env.orderId("#1001")}`, null);
    m = await owner.latest();
    text = plain(m.html);
    expect(text).not.toContain("Fictional");
    expect(text).not.toContain(s.waybillNumber!);
    expect(text).toContain("Місце й опис подій приховано");
    // off — без подробиць, тож і без окремого захищеного повідомлення (як раніше).
    expect(m.protect).toBe(false);
    expect(buttonsOf(m).some(([, d]) => d === "m:hide")).toBe(false);

    await owner.tap(`w:trf:${s.id}`, m.messageId);
    const result = await owner.latest();
    expect(plain(result.html)).toContain("не підтримує відстеження через API");
    const [job] = await env.handle.db.select().from(messengerJournal).where(and(eq(messengerJournal.kind, "job"), eq(messengerJournal.action, "tracking.refresh")));
    expect(job).toMatchObject({ outcome: "refused", targetType: "shipment", targetId: s.id });
  });

  it("tracking by order number from a text command (w:trk:1001) and an order without a waybill", async () => {
    await owner.tap("w:trk:1001", null);
    expect(plain((await owner.latest()).html)).toContain("📡 Відстеження #1001");
    await owner.tap(`w:trk:${await env.orderId("#1005")}`, null);
    const none = await owner.latest();
    expect(plain(none.html)).toContain("Накладної ще немає");
    // Без накладної подробиць немає — звичайне повідомлення (без protect і «Приховати»).
    expect(none.protect).toBe(false);
    expect(buttonsOf(none).some(([, d]) => d === "m:hide")).toBe(false);
  });

  it("«Refresh» with a carrier that tracks: on_request → short result in the progress message + details as a NEW protected message with «Hide»; off → one masked message", async () => {
    const carrier = new FictionalTrackingCarrier();
    const tracked = harness(env, { carriers: createCarrierRegistry([carrier, ...env.ctx().carriers.list()], "test"), time: h.time });
    const chat = tracked.chat(owner.address);
    // Уже передане перевізнику (не в черзі пакування — інші тести рахують чергу).
    const [o] = await env.handle.db
      .insert(orders)
      .values({ source: "demo", orderNumber: "#7690", status: "in_transit", currency: "EUR", subtotal: "10.00", total: "10.00", shipCountryCode: "DE", placedAt: new Date() })
      .returning({ id: orders.id });
    const [s] = await env.handle.db
      .insert(shipments)
      .values({
        orderId: o!.id,
        carrierCode: "trk",
        mode: "test",
        status: "created",
        carrierReference: "OT-TRK-7690",
        waybillNumber: "TRK7690000123",
        handedOverAt: new Date(),
        createdBy: "test",
      })
      .returning({ id: shipments.id });

    let mark = await chat.mark();
    expect((await chat.tap(`w:trf:${s!.id}`, null)).outcome).toBe("ok");
    let out = (await chat.since(mark)).filter((x) => x.kind === "message");
    const progress = out.find((x) => !x.protect)!;
    expect(plain((await chat.message(progress.messageId)).html)).toContain("подробиці нижче окремим повідомленням");
    expect(plain((await chat.message(progress.messageId)).html)).not.toContain("Fictional");
    const details = out.filter((x) => x.protect);
    expect(details).toHaveLength(1);
    const detailsText = plain(details[0]!.html);
    expect(detailsText).toContain("📡 Відстеження #7690");
    expect(detailsText).toContain("TRK7690000123");
    expect(detailsText).toContain("Fictional pickup branch 7");
    expect(detailsText).toContain("Fictional city, branch 7");
    expect(buttonsOf(details[0]!)).toEqual(expect.arrayContaining([["🙈 Приховати", "m:hide"], ["🔄 Оновити", `w:trf:${s!.id}`]]));

    await setPolicy(env, { personalData: "off" });
    mark = await chat.mark();
    expect((await chat.tap(`w:trf:${s!.id}`, null)).outcome).toBe("ok");
    out = (await chat.since(mark)).filter((x) => x.kind === "message");
    expect(out.every((x) => !x.protect)).toBe(true);
    const masked = plain((await chat.message(out[0]!.messageId)).html);
    expect(masked).toMatch(/✅ Статус перевірено у перевізника \(змін: \d+\)\./);
    expect(masked).not.toContain("Fictional");
    expect(masked).not.toContain("TRK7690000123");

    // Лише стан документа: словами й без технічного коду — і коли показ персональних даних вимкнено.
    h.time.advance(61_000);
    carrier.answer = { carrierStatusCode: "doc:Accepted", carrierStatusText: null, statusAt: null, events: [], source: "list", basis: "document" };
    await env.handle.db.update(shipments).set({ trackingStatus: null, carrierStatusCode: null, carrierStatusText: null, handedOverAt: null }).where(eq(shipments.id, s!.id));
    await env.handle.db.delete(shipmentTrackingEvents).where(eq(shipmentTrackingEvents.shipmentId, s!.id));
    mark = await chat.mark();
    await chat.tap(`w:trf:${s!.id}`, null);
    out = (await chat.since(mark)).filter((x) => x.kind === "message");
    const documentText = plain((await chat.message(out[0]!.messageId)).html);
    expect(documentText).toContain("Статус перевізника: Накладну перевірено й прийнято (стан документа, а не рух посилки)");
    expect(documentText).not.toContain("doc:");

    // Перевізник не знає номера: не «✅ Статус перевірено» і не «Ще не перевірявся».
    carrier.answer = null;
    await env.handle.db.update(shipments).set({ trackingStatus: null, carrierStatusCode: null }).where(eq(shipments.id, s!.id));
    mark = await chat.mark();
    await chat.tap(`w:trf:${s!.id}`, null);
    out = (await chat.since(mark)).filter((x) => x.kind === "message");
    const unknownText = plain((await chat.message(out[0]!.messageId)).html);
    expect(unknownText).toContain("Перевізник поки не має даних за цим номером. Спробуйте пізніше.");
    expect(unknownText).toContain("Статус відстеження: Перевізник ще не має даних");
    expect(unknownText).not.toContain("Статус перевірено");
  });

  it("documents menu: carrier kinds of the active waybill + own invoice; label → protected PDF (test carrier, 1 page)", async () => {
    const id = await env.orderId("#1009");
    await owner.tap(`w:doc:${id}`, null);
    const menu = await owner.latest();
    expect(buttonsOf(menu)).toEqual(
      expect.arrayContaining([
        ["🏷 Етикетка", `w:dl:${id}:label`],
        ["🧾 Інвойс (PDF застосунку)", `w:dl:${id}:own_invoice`],
      ]),
    );
    expect(plain(menu.html)).toContain("із забороною пересилання");

    const mark = await owner.mark();
    const r = await owner.tap(`w:dl:${id}:label`, menu.messageId);
    expect(r.outcome).toBe("ok");
    const after = await owner.since(mark);
    const doc = after.find((x) => x.kind === "document")!;
    expect(doc).toMatchObject({ name: "label-1009.pdf", contentType: "application/pdf", protect: true, status: "stored" });
    expect(doc.caption).toBe("Етикетка · #1009");
    const pdf = await PDFDocument.load(docBytes(doc));
    expect(pdf.getPageCount()).toBe(1);
    const progress = after.find((x) => x.kind === "message")!;
    expect(plain((await owner.message(progress.messageId)).html)).toContain("📄 Етикетка замовлення #1009 — нижче");
    const [job] = await env.handle.db.select().from(messengerJournal).where(and(eq(messengerJournal.kind, "job"), eq(messengerJournal.action, "doc.send"))).limit(1);
    expect(job).toMatchObject({ outcome: "ok", targetType: "order", targetId: id });
  });

  it("documents of an order WITHOUT a waybill: the menu still offers the app's own invoice (carrier documents — none yet)", async () => {
    const id = await env.orderId("#1012");
    await owner.tap(`w:doc:${id}`, null);
    const menu = await owner.latest();
    expect(plain(menu.html)).toContain("📄 Документи #1012");
    expect(plain(menu.html)).toContain("Документів перевізника немає");
    expect(buttonsOf(menu)).toEqual(expect.arrayContaining([["🧾 Інвойс (PDF застосунку)", `w:dl:${id}:own_invoice`]]));
    expect(buttonsOf(menu).some(([, d]) => d === `w:dl:${id}:label`)).toBe(false);
    const mark = await owner.mark();
    await owner.tap(`w:dl:${id}:own_invoice`, menu.messageId);
    const doc = (await owner.since(mark)).find((x) => x.kind === "document");
    expect(doc).toMatchObject({ name: "invoice-1012.pdf", protect: true });
  });

  it("own invoice: A4 PDF from loadOrderInvoice with Cyrillic seller data (DejaVu embedded, ToUnicode has Cyrillic)", async () => {
    const id = await env.orderId("#1011");
    await owner.tap(`w:dl:${id}:own_invoice`, null);
    const doc = await owner.last("document");
    expect(doc).toMatchObject({ name: "invoice-1011.pdf", contentType: "application/pdf", protect: true });
    const bytes = docBytes(doc);
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(1);
    const [w, hgt] = [pdf.getPage(0).getWidth(), pdf.getPage(0).getHeight()];
    expect(Math.round(w)).toBe(595);
    expect(Math.round(hgt)).toBe(842);
    const streams = pdfStreams(bytes);
    expect(streams).toMatch(/\/BaseFont\s*\/DejaVuSans-\d+/);
    expect(streams).toMatch(/\/BaseFont\s*\/DejaVuSans-Bold-\d+/);
    // Продавець демо: «ONE TUNNE (демо)», «вул. Демонстраційна, 1», «Київ» — кириличні гліфи в підмножині шрифту.
    for (const ch of ["Д", "К", "ї", "м", "л"]) expect(toUnicodeHas(streams, ch), ch).toBe(true);
  });

  it("personal data off: documents menu and forged downloads → explanation only, no document; the action itself refuses too", async () => {
    await setPolicy(env, { personalData: "off" });
    const id = await env.orderId("#1009");
    let r = await owner.tap(`w:doc:${id}`, null);
    expect(r.outcome).toBe("refused");
    const m = await owner.latest();
    expect(plain(m.html)).toContain("власник вимкнув їх надсилання в боті");
    expect(buttonTexts(m).some((t) => t.includes("Етикетка"))).toBe(false);
    const mark = await owner.mark();
    for (const data of [`w:dl:${id}:label`, `w:dl:${id}:own_invoice`, "w:inv", "w:lbl"]) {
      r = await owner.tap(data, null);
      expect(r.outcome, data).toBe("refused");
    }
    expect((await owner.since(mark)).filter((x) => x.kind === "document")).toHaveLength(0);

    // Захист і в самій дії (політика могла змінитися між натисканням і фоновим виконанням).
    const req = {
      ctx: env.ctx(DEMO_OWNER),
      actor: DEMO_OWNER,
      link: { id: "00000000-0000-4000-8000-000000000001" } as LinkView,
      locale: "uk",
      t: makeT("uk"),
      caps: SIMULATOR_CAPS,
      policy: { enabled: true, personalData: "off", allowStaff: true },
      confirmationId: "00000000-0000-4000-8000-000000000002",
    } as const;
    const single = await SEND_DOCUMENT_ACTION.execute({ ...req, payload: { orderId: id, kind: "label" } } as ActionRequest<{ orderId: string; kind: "label" }>);
    expect(single).toMatchObject({ outcome: "refused", code: "personal_data_off" });
    expect(single.extra ?? []).toHaveLength(0);
    const bulk = await BULK_INVOICES_ACTION.execute({ ...req, payload: { from: 0 } } as ActionRequest<{ from: number }>);
    expect(bulk).toMatchObject({ outcome: "refused", code: "personal_data_off" });
  });

  it("queue documents without a part number → PREVIEW only (orders, parts, personal-data note, «📤 Надіслати»); nothing is sent before the button; a bare mention is not a command", async () => {
    const confirmations = async () => (await env.handle.db.select().from(messengerConfirmations)).length;
    const before = await confirmations();
    const mark = await owner.mark();
    for (const data of ["w:inv", "w:lbl"]) expect((await owner.tap(data, null)).outcome, data).toBe("ok");
    // Явний запит текстом — той самий перегляд; згадка в однині, питання чи скарга — «не зрозумів».
    for (const phrase of ["Надішли всі інвойси", "інвойси", "скільки інвойсів", "send all invoices", "роздрукуй етикетки"]) {
      expect((await owner.text(phrase)).outcome, phrase).toBe("ok");
      expect(plain((await owner.latest()).html), phrase).toMatch(/(Інвойси|Етикетки) черги пакування/);
    }
    for (const phrase of ["що таке інвойс?", "інвойс неправильний", "the invoice is wrong", "етикетка порвалась", "label?"]) {
      expect((await owner.text(phrase)).outcome, phrase).toBe("invalid");
      expect(plain((await owner.latest()).html), phrase).toContain(T_UK("bot.core.notUnderstood"));
    }
    expect((await owner.since(mark)).filter((x) => x.kind === "document")).toHaveLength(0);
    // Жодної відкладеної дії (startDeferredAction вставляє рядок messenger_confirmations) і жодного запуску doc.bulk_*.
    expect(await confirmations()).toBe(before);
    expect(await env.handle.db.select().from(messengerJournal).where(inArray(messengerJournal.action, ["doc.bulk_invoices", "doc.bulk_labels"]))).toHaveLength(0);

    await owner.tap("w:inv", null);
    const inv = await owner.latest();
    let text = plain(inv.html);
    expect(text).toContain("🧾 Інвойси черги пакування");
    expect(text).toContain("Замовлень у черзі: 4");
    expect(text).toContain("Частин (PDF): 1 (до 50 замовлень у частині)");
    expect(text).toContain("персональні дані покупців");
    expect(text).toContain("лише після натискання «📤 Надіслати»");
    expect(buttonsOf(inv)).toEqual(expect.arrayContaining([["📤 Надіслати (1 частину)", "w:inv:0"]]));
    await owner.tap("w:lbl", null);
    const lbl = await owner.latest();
    expect(plain(lbl.html)).toContain("🏷 Етикетки черги пакування");
    expect(plain(lbl.html)).toContain("Частин (PDF): 1 (до 25 замовлень у частині)");
    expect(buttonsOf(lbl)).toEqual(expect.arrayContaining([["📤 Надіслати (1 частину)", "w:lbl:0"]]));

    // Порожня черга — коротке пояснення без кнопки надсилання.
    const queued = await env.handle.db
      .select({ id: orders.id, status: orders.status })
      .from(orders)
      .where(inArray(orders.status, ["waybill_created", "awaiting_picking", "packed"]));
    expect(queued.length).toBeGreaterThan(0);
    await env.handle.db.update(orders).set({ status: "delivered" }).where(inArray(orders.id, queued.map((q) => q.id)));
    try {
      expect((await owner.tap("w:inv", null)).outcome).toBe("refused");
      const empty = await owner.latest();
      text = plain(empty.html);
      expect(text).toContain("У черзі пакування немає замовлень зі створеною накладною.");
      expect(buttonsOf(empty).some(([, d]) => d.startsWith("w:inv:"))).toBe(false);
    } finally {
      for (const q of queued) await env.handle.db.update(orders).set({ status: q.status }).where(eq(orders.id, q.id));
    }
  });

  it("packing queue invoices: one PDF per part (≤ 50), one invoice per page, protected, caption with the part range", async () => {
    await owner.command("waybills");
    await owner.press("Інвойси черги пакування");
    const mark = await owner.mark();
    await owner.press("📤 Надіслати");
    const out = await owner.since(mark);
    const docs = out.filter((x) => x.kind === "document");
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ name: "invoices-part-1.pdf", protect: true });
    expect(docs[0]!.caption).toMatch(/^Інвойси · частина 1: #\d+ – #\d+ \(4 замовлення\)$/);
    const pdf = await PDFDocument.load(docBytes(docs[0]!));
    expect(pdf.getPageCount()).toBe(4);
    const summary = plain((await owner.latest()).html);
    expect(summary).toContain("🧾 Інвойси черги пакування");
    expect(summary).toContain("Замовлень у черзі: 4");
    expect(summary).toContain("Частини: надіслано 1 з 1 (від 1-ї)");
    // Наступних частин немає: «w:inv:1» → «більше частин немає», без документів.
    const r = await owner.tap("w:inv:1", null);
    expect(r.outcome).toBe("ok");
    expect(plain((await owner.latest()).html)).toContain("Більше частин немає");
  });

  it("packing queue labels: merged PDF per part ≤ 25 with skipped orders and reasons; several parts in one run", async () => {
    // 23 вигадані замовлення черги з накладними, яких немає у тестового перевізника → етикетку пропущено з причиною.
    const now = new Date();
    for (let i = 0; i < 23; i++) {
      const number = `#77${String(i).padStart(2, "0")}`;
      const [o] = await env.handle.db
        .insert(orders)
        .values({ source: "demo", orderNumber: number, status: "waybill_created", currency: "EUR", subtotal: "10.00", total: "10.00", shipCountryCode: "DE", placedAt: now })
        .returning({ id: orders.id });
      await env.handle.db.insert(shipments).values({
        orderId: o!.id,
        carrierCode: "test",
        mode: "test",
        status: "created",
        carrierReference: `OT-FAKE-${i}`,
        waybillNumber: `FAKE${String(i).padStart(6, "0")}`,
        createdBy: "test",
      });
    }
    await owner.command("waybills");
    await owner.press("Етикетки черги пакування");
    const preview = plain((await owner.latest()).html);
    expect(preview).toContain("Замовлень у черзі: 27");
    expect(preview).toContain("Частин (PDF): 2 (до 25 замовлень у частині)");
    const mark = await owner.mark();
    await owner.press("📤 Надіслати (2 частини)");
    const out = await owner.since(mark);
    const docs = out.filter((x) => x.kind === "document");
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ name: "labels-part-1.pdf", protect: true });
    const pdf = await PDFDocument.load(docBytes(docs[0]!));
    expect(pdf.getPageCount()).toBe(4);
    const summary = plain((await owner.latest()).html);
    expect(summary).toContain("Замовлень у черзі: 27");
    expect(summary).toContain("Частини: надіслано 1 з 2 (від 1-ї)");
    expect(summary).toContain("Частина 2: жодного документа");
    expect(summary).toMatch(/Пропущено: 23/);
    expect(summary).toContain("помилка перевізника");
    expect(summary).toContain("… і ще 8");
  });

  it("a file over the channel limit (caps.maxDocumentBytes) is not sent: «too large» for one document and for a part", async () => {
    const small = harness(env, { caps: { ...SIMULATOR_CAPS, maxDocumentBytes: 2_000 }, time: h.time });
    const chat = small.chat(owner.address);
    const mark = await chat.mark();
    await chat.tap(`w:dl:${await env.orderId("#1001")}:own_invoice`, null);
    let out = await chat.since(mark);
    expect(out.filter((x) => x.kind === "document")).toHaveLength(0);
    expect(plain((await chat.latest()).html)).toContain("Документ завеликий для Telegram");
    await chat.tap("w:inv:0", null);
    out = await chat.since(mark);
    expect(out.filter((x) => x.kind === "document")).toHaveLength(0);
    expect(plain((await chat.latest()).html)).toContain("Частина 1 завелика для Telegram");
  });

  it("parts are read from the stage-7 plan paths; staff with packing.perform may request queue documents", async () => {
    expect(idsOfPart({ path: `picking/labels?ids=${queueIds.join(",")}` })).toEqual(queueIds);
    expect(idsOfPart({ path: "picking/print?ids=bad,,x&docs=invoice" })).toEqual([]);
    const mark = await staff.mark();
    await staff.tap("w:inv", null);
    expect((await staff.since(mark)).filter((x) => x.kind === "document")).toHaveLength(0);
    await staff.press("📤 Надіслати");
    expect((await staff.since(mark)).filter((x) => x.kind === "document")).toHaveLength(1);
  });
});
