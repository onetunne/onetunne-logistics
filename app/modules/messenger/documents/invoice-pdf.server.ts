/**
 * Етап 8 (S8-2A): власний комерційний інвойс застосунку у PDF для бота (docs/stage8-design.md §8.4).
 *
 * Дані — ТІ САМІ, що на сторінці друку app/pages/order-invoice.tsx (loadOrderInvoice → CommercialInvoice; нічого не
 * вигадується, відсутнє — «—»): заголовок (COMMERCIAL / PROFORMA INVOICE), реквізити (номер і дата інвойсу, номер
 * замовлення, накладна, Incoterms, причина експорту, валюта), продавець / експортер і покупець / одержувач, таблиця
 * товарів (опис + місцевий опис, матеріал, SKU; HS-код, походження, кількість, вартість, вага), підсумки, декларація з
 * рядками підпису. Як і сторінка, документ англійською (його читає митниця країни призначення): гроші, вага й назви
 * країн — мовою en.
 *
 * pdf-lib + @pdf-lib/fontkit + DejaVu Sans (вільна ліцензія, app/assets/fonts/): кирилиця й латиниця з діакритикою.
 * fontkit і файли шрифтів завантажуються ЛИШЕ під час створення PDF (не в пам'яті процесу постійно); у файл
 * вбудовується підмножина гліфів. A4, поля 40 pt; довгий інвойс — на кількох сторінках (шапка таблиці повторюється),
 * у нижньому колонтитулі — номер інвойсу й сторінка.
 *
 * Пакет (renderInvoicesPdf): один PDF на частину ≤ INVOICE_PDF_MAX_INVOICES інвойсів — кожен із нової сторінки, шрифти
 * спільні (файл малий). Між інвойсами — поступка циклу подій (setImmediate): 50 інвойсів малюються ~1 с (на Render з
 * 0,1 CPU — довше), а завдання бота працює у веб-процесі — інші запити не чекають на всю частину (фінальний огляд, D12).
 * PDF містить персональні дані покупця — бот надсилає його лише на явний запит із protect.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import type { ExportReason, Incoterm } from "~/integrations/carriers/types";
import { countryName, formatMoney, formatWeight } from "~/lib/format";
import type { CommercialInvoice, InvoiceParty } from "~/modules/customs/invoice";

/** Інвойсів в одному PDF (частина пакета; та сама межа, що сторінки друку picking/print). */
export const INVOICE_PDF_MAX_INVOICES = 50;
/** Файли шрифтів (каталог app/assets/fonts відносно робочого каталогу процесу). */
export const INVOICE_FONT_FILES = { regular: "DejaVuSans.ttf", bold: "DejaVuSans-Bold.ttf" } as const;

export interface InvoicePdfEntry {
  invoice: CommercialInvoice;
  /** Номер замовлення («#1001») — loadOrderInvoice його не повертає (як і сторінка друку). */
  orderNumber: string;
}

/** Мова документа (гроші, вага, назви країн) — англійська незалежно від мови бота (як сторінка друку). */
const DOC_LOCALE = "en" as const;
const A4: [number, number] = [595.28, 841.89];
const MARGIN = 40;
const FOOTER = 18;
const WIDTH = A4[0] - 2 * MARGIN;
const BLACK = rgb(0, 0, 0);
const GREY = rgb(0.4, 0.4, 0.4);
const RULE = rgb(0.72, 0.72, 0.72);
const DASH = "—";
/** Найбільше рядків опису однієї позиції (захист від безмежного тексту). */
const MAX_DESCRIPTION_LINES = 24;

const DOC_TITLE: Record<CommercialInvoice["type"], string> = {
  commercial: "COMMERCIAL INVOICE",
  proforma: "PROFORMA INVOICE",
};

const INCOTERM_LABEL: Record<Incoterm, string> = {
  DAP: "DAP (Delivered At Place)",
  DDP: "DDP (Delivered Duty Paid)",
};

const EXPORT_REASON_LABEL: Record<ExportReason, string> = {
  sale: "Sale",
  personal: "Personal use",
  repair: "Repair",
  return: "Return",
  other: "Other",
};

const DECLARATION =
  "I declare that the information on this invoice is true and correct and that the contents of this shipment are as stated above.";

/** Колонки таблиці товарів (сума ширин = ширина сторінки без полів). */
const COLUMNS: ReadonlyArray<{ title: string; width: number; right?: boolean }> = [
  { title: "#", width: 16 },
  { title: "Description of goods", width: 158 },
  { title: "HS code", width: 61 },
  { title: "Origin", width: 36 },
  { title: "Qty", width: 28, right: true },
  { title: "Unit value", width: 58, right: true },
  { title: "Total value", width: 62, right: true },
  { title: "Unit weight", width: 46, right: true },
  { title: "Total weight", width: 50, right: true },
];
const CELL_PAD = 2;

interface Fonts {
  regular: PDFFont;
  bold: PDFFont;
}

/** Текст для PDF: без керівних символів (переноси, табуляції), пробіли — один. */
export function pdfText(value: string | number | null | undefined): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Перенесення тексту за шириною (за словами; задовге слово — за символами). Порожнє → [""] */
export function wrapText(text: string, font: PDFFont, size: number, width: number): string[] {
  const words = pdfText(text).split(" ").filter(Boolean);
  if (words.length === 0) return [""];
  const fits = (s: string) => font.widthOfTextAtSize(s, size) <= width;
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (fits(candidate)) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    if (fits(word)) {
      line = word;
      continue;
    }
    let chunk = "";
    for (const ch of Array.from(word)) {
      if (chunk && !fits(chunk + ch)) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk += ch;
      }
    }
    line = chunk;
  }
  if (line) lines.push(line);
  return lines;
}

/** Записувач сторінок одного документа: поточна сторінка, позиція по вертикалі, перенесення на нову сторінку. */
class Writer {
  page!: PDFPage;
  y = 0;
  /** Сторінки поточного інвойсу (для колонтитула «сторінка i / n»). */
  pages: PDFPage[] = [];

  constructor(
    private readonly pdf: PDFDocument,
    readonly fonts: Fonts,
  ) {}

  newPage(): void {
    this.page = this.pdf.addPage(A4);
    this.pages.push(this.page);
    this.y = A4[1] - MARGIN;
  }

  /** Чи вміститься блок висотою h; інакше — нова сторінка. Повертає true, якщо додано сторінку. */
  ensure(h: number): boolean {
    if (this.y - h >= MARGIN + FOOTER) return false;
    this.newPage();
    return true;
  }

  text(value: string, x: number, y: number, size: number, font: PDFFont = this.fonts.regular, color = BLACK): void {
    const s = pdfText(value);
    if (s) this.page.drawText(s, { x, y, size, font, color });
  }

  /** Текст, вирівняний праворуч до xRight. */
  textRight(value: string, xRight: number, y: number, size: number, font: PDFFont = this.fonts.regular, color = BLACK): void {
    const s = pdfText(value);
    if (s) this.page.drawText(s, { x: xRight - font.widthOfTextAtSize(s, size), y, size, font, color });
  }

  rule(y: number, x1 = MARGIN, x2 = MARGIN + WIDTH, thickness = 0.5): void {
    this.page.drawLine({ start: { x: x1, y }, end: { x: x2, y }, thickness, color: RULE });
  }
}

const money = (invoice: CommercialInvoice, amount: string) => formatMoney(amount, invoice.currency, DOC_LOCALE);
const weight = (grams: number | null) => (grams === null ? DASH : formatWeight(grams, DOC_LOCALE));
const orDash = (value: string | null | undefined) => (value && pdfText(value) ? value : DASH);

/** Рядки блоку сторони (той самий склад, що Party на сторінці друку). */
function partyLines(party: InvoiceParty, showTaxId: boolean): { title: string; lines: string[] } {
  const lines: string[] = [];
  if (party.company && party.name) lines.push(`Contact: ${party.name}`);
  lines.push(...party.addressLines);
  lines.push(party.countryCode ? `${countryName(party.countryCode, DOC_LOCALE)} (${party.countryCode})` : DASH);
  if (showTaxId) lines.push(`Tax ID: ${orDash(party.taxId)}`);
  if (party.eori) lines.push(`EORI: ${party.eori}`);
  if (party.ioss) lines.push(`IOSS: ${party.ioss}`);
  if (party.phone) lines.push(`Phone: ${party.phone}`);
  if (party.email) lines.push(`Email: ${party.email}`);
  return { title: orDash(party.company ?? party.name), lines };
}

function drawMeta(w: Writer, entry: InvoicePdfEntry): void {
  const { invoice } = entry;
  const { regular, bold } = w.fonts;
  const rows: Array<[string, string]> = [
    ["Invoice No.", invoice.number],
    ["Invoice date", invoice.date],
    ["Order No.", entry.orderNumber],
    ["Waybill / AWB No.", orDash(invoice.waybillNumber)],
    ["Incoterms", INCOTERM_LABEL[invoice.incoterm] ?? invoice.incoterm],
    ["Reason for export", EXPORT_REASON_LABEL[invoice.exportReason] ?? invoice.exportReason],
    ["Currency", invoice.currency],
  ];
  const labelWidth = 120;
  for (const [label, value] of rows) {
    const lines = wrapText(value, regular, 9, WIDTH - labelWidth);
    w.ensure(lines.length * 11 + 2);
    w.text(label, MARGIN, w.y - 9, 9, bold, GREY);
    lines.forEach((line, i) => w.text(line, MARGIN + labelWidth, w.y - 9 - i * 11, 9));
    w.y -= lines.length * 11 + 2;
  }
}

function drawParties(w: Writer, invoice: CommercialInvoice): void {
  const { regular, bold } = w.fonts;
  const gap = 16;
  const colWidth = (WIDTH - gap) / 2;
  const columns = [
    { heading: "Seller / Exporter", ...partyLines(invoice.seller, true) },
    { heading: "Buyer / Consignee", ...partyLines(invoice.buyer, false) },
  ].map((c) => ({
    heading: c.heading,
    title: wrapText(c.title, bold, 10, colWidth),
    lines: c.lines.flatMap((l) => wrapText(l, regular, 9, colWidth)),
  }));
  const height = Math.max(...columns.map((c) => 12 + c.title.length * 12 + c.lines.length * 11)) + 4;
  w.ensure(height);
  const top = w.y;
  columns.forEach((c, i) => {
    const x = MARGIN + i * (colWidth + gap);
    let y = top - 9;
    w.text(c.heading, x, y, 8, bold, GREY);
    y -= 13;
    for (const line of c.title) {
      w.text(line, x, y, 10, bold);
      y -= 12;
    }
    for (const line of c.lines) {
      w.text(line, x, y, 9);
      y -= 11;
    }
  });
  w.y = top - height;
}

function drawTableHeader(w: Writer): void {
  const { bold } = w.fonts;
  const size = 7.5;
  const cells = COLUMNS.map((c) => wrapText(c.title, bold, size, c.width - 2 * CELL_PAD));
  const height = Math.max(...cells.map((l) => l.length)) * 9 + 4;
  w.ensure(height + 14);
  w.rule(w.y);
  let x = MARGIN;
  COLUMNS.forEach((c, i) => {
    cells[i]!.forEach((line, j) => {
      const y = w.y - 8 - j * 9;
      if (c.right) w.textRight(line, x + c.width - CELL_PAD, y, size, bold, GREY);
      else w.text(line, x + CELL_PAD, y, size, bold, GREY);
    });
    x += c.width;
  });
  w.y -= height;
  w.rule(w.y);
}

function drawTable(w: Writer, invoice: CommercialInvoice): void {
  const { regular } = w.fonts;
  const size = 8;
  const lineHeight = 10;
  drawTableHeader(w);
  for (const l of invoice.lines) {
    const descWidth = COLUMNS[1]!.width - 2 * CELL_PAD;
    const desc = [
      ...wrapText(l.description, regular, size, descWidth).map((text) => ({ text, sub: false })),
      ...(l.descriptionLocal ? wrapText(l.descriptionLocal, regular, size, descWidth).map((text) => ({ text, sub: true })) : []),
      ...(l.material ? wrapText(`Material: ${l.material}`, regular, size, descWidth).map((text) => ({ text, sub: true })) : []),
      ...(l.sku ? wrapText(`SKU: ${l.sku}`, regular, size, descWidth).map((text) => ({ text, sub: true })) : []),
    ].slice(0, MAX_DESCRIPTION_LINES);
    const cells: string[][] = [
      [String(l.position)],
      [],
      wrapText(orDash(l.hsCode), regular, size, COLUMNS[2]!.width - 2 * CELL_PAD),
      wrapText(orDash(l.countryOfOrigin), regular, size, COLUMNS[3]!.width - 2 * CELL_PAD),
      [String(l.quantity)],
      wrapText(money(invoice, l.unitValue), regular, size, COLUMNS[5]!.width - 2 * CELL_PAD),
      wrapText(money(invoice, l.lineValue), regular, size, COLUMNS[6]!.width - 2 * CELL_PAD),
      wrapText(weight(l.unitWeightGrams), regular, size, COLUMNS[7]!.width - 2 * CELL_PAD),
      wrapText(weight(l.lineWeightGrams), regular, size, COLUMNS[8]!.width - 2 * CELL_PAD),
    ];
    const rows = Math.max(desc.length, ...cells.map((c) => c.length));
    const height = rows * lineHeight + 4;
    if (w.ensure(height)) drawTableHeader(w);
    let x = MARGIN;
    COLUMNS.forEach((c, i) => {
      if (i === 1) {
        desc.forEach((d, j) => w.text(d.text, x + CELL_PAD, w.y - 9 - j * lineHeight, size, regular, d.sub ? GREY : BLACK));
      } else {
        cells[i]!.forEach((line, j) => {
          const y = w.y - 9 - j * lineHeight;
          if (c.right) w.textRight(line, x + c.width - CELL_PAD, y, size);
          else w.text(line, x + CELL_PAD, y, size);
        });
      }
      x += c.width;
    });
    w.y -= height;
    w.rule(w.y);
  }
}

function drawTotals(w: Writer, invoice: CommercialInvoice): void {
  const { regular, bold } = w.fonts;
  const units = invoice.lines.reduce((sum, l) => sum + l.quantity, 0);
  const rows: Array<[string, string, boolean]> = [
    ["Total quantity", String(units), false],
    ["Goods total", money(invoice, invoice.goodsTotal), false],
    ["Shipping charge", money(invoice, invoice.shippingCharge), false],
    [`Total (${invoice.currency})`, money(invoice, invoice.total), true],
    [invoice.weightIncludesPackaging ? "Total gross weight" : "Total net weight", invoice.totalWeightGrams > 0 ? weight(invoice.totalWeightGrams) : DASH, false],
  ];
  const right = MARGIN + WIDTH;
  w.y -= 6;
  for (const [label, value, strong] of rows) {
    w.ensure(13);
    const font = strong ? bold : regular;
    w.textRight(label, right - 110, w.y - 9, 9, font, strong ? BLACK : GREY);
    w.textRight(value, right, w.y - 9, 9, font);
    w.y -= 13;
  }
}

function drawDeclaration(w: Writer): void {
  const { regular } = w.fonts;
  const lines = wrapText(DECLARATION, regular, 9, WIDTH);
  w.ensure(lines.length * 11 + 70);
  w.y -= 12;
  lines.forEach((line, i) => w.text(line, MARGIN, w.y - 9 - i * 11, 9));
  w.y -= lines.length * 11 + 36;
  const slot = (WIDTH - 2 * 20) / 3;
  ["Name", "Signature", "Date"].forEach((label, i) => {
    const x = MARGIN + i * (slot + 20);
    w.page.drawLine({ start: { x, y: w.y }, end: { x: x + slot, y: w.y }, thickness: 0.7, color: BLACK });
    w.text(label, x, w.y - 10, 8, regular, GREY);
  });
  w.y -= 16;
}

function drawFooters(w: Writer, invoice: CommercialInvoice): void {
  const total = w.pages.length;
  w.pages.forEach((page, i) => {
    const text = `${invoice.number} · Page ${i + 1} / ${total}`;
    const size = 7;
    page.drawText(text, {
      x: MARGIN + WIDTH - w.fonts.regular.widthOfTextAtSize(text, size),
      y: MARGIN - 10,
      size,
      font: w.fonts.regular,
      color: GREY,
    });
  });
}

function drawInvoice(w: Writer, entry: InvoicePdfEntry): void {
  const { invoice } = entry;
  w.pages = [];
  w.newPage();
  w.text(DOC_TITLE[invoice.type] ?? DOC_TITLE.commercial, MARGIN, w.y - 16, 16, w.fonts.bold);
  w.y -= 28;
  drawMeta(w, entry);
  w.y -= 10;
  drawParties(w, invoice);
  w.y -= 8;
  drawTable(w, invoice);
  drawTotals(w, invoice);
  drawDeclaration(w);
  drawFooters(w, invoice);
}

type FontkitArg = Parameters<PDFDocument["registerFontkit"]>[0];

/** fontkit — лише під час створення PDF (ESM-збірка пакета віддає об'єкт як default, CommonJS — як модуль). */
async function loadFontkit(): Promise<FontkitArg> {
  const mod: unknown = await import("@pdf-lib/fontkit");
  const value = (mod as { default?: unknown }).default ?? mod;
  return value as FontkitArg;
}

async function loadFonts(): Promise<{ regular: Uint8Array; bold: Uint8Array }> {
  const dir = path.resolve(process.cwd(), "app/assets/fonts");
  const [regular, bold] = await Promise.all([
    readFile(path.join(dir, INVOICE_FONT_FILES.regular)),
    readFile(path.join(dir, INVOICE_FONT_FILES.bold)),
  ]);
  return { regular, bold };
}

/** Поступка циклу подій: інші запити (вебхук, сторінки) обробляються між інвойсами пакета. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Один PDF з кількома інвойсами (частина пакета, ≤ INVOICE_PDF_MAX_INVOICES): кожен інвойс — з нової сторінки,
 * шрифти вбудовано один раз (підмножина гліфів); між інвойсами — поступка циклу подій. Порожній або завеликий перелік —
 * RangeError (помилка програміста).
 */
export async function renderInvoicesPdf(entries: readonly InvoicePdfEntry[]): Promise<Uint8Array> {
  if (entries.length === 0) throw new RangeError("invoice pdf: no invoices");
  if (entries.length > INVOICE_PDF_MAX_INVOICES) throw new RangeError(`invoice pdf: at most ${INVOICE_PDF_MAX_INVOICES} invoices`);
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(await loadFontkit());
  const bytes = await loadFonts();
  const fonts: Fonts = {
    regular: await pdf.embedFont(bytes.regular, { subset: true }),
    bold: await pdf.embedFont(bytes.bold, { subset: true }),
  };
  const w = new Writer(pdf, fonts);
  for (const [i, entry] of entries.entries()) {
    if (i > 0) await yieldToEventLoop();
    drawInvoice(w, entry);
  }
  const first = entries[0]!.invoice;
  pdf.setTitle(entries.length === 1 ? `${DOC_TITLE[first.type] ?? DOC_TITLE.commercial} ${first.number}` : "Commercial invoices");
  pdf.setCreator("ONE TUNNE Logistics");
  pdf.setProducer("ONE TUNNE Logistics");
  return pdf.save();
}

/** PDF одного інвойсу (кнопка «Інвойс (PDF застосунку)» у боті). */
export async function renderInvoicePdf(entry: InvoicePdfEntry): Promise<Uint8Array> {
  return renderInvoicesPdf([entry]);
}
