/**
 * Етап 8 (S8-2A): власний PDF комерційного інвойсу (app/modules/messenger/documents/invoice-pdf.server.ts) — ті самі
 * поля, що сторінка друку order-invoice.tsx; DejaVu Sans (кирилиця, латиниця з діакритикою); A4; кілька сторінок для
 * довгого інвойсу; пакет ≤ 50 інвойсів (кожен із нової сторінки). Дані вигадані. Текст PDF перевіряється картою
 * ToUnicode (завжди) і, якщо в системі є pdftotext (poppler), — повним витягом тексту.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { buildCommercialInvoice, type CommercialInvoice } from "~/modules/customs/invoice";
import { INVOICE_PDF_MAX_INVOICES, renderInvoicePdf, renderInvoicesPdf } from "~/modules/messenger/documents/invoice-pdf.server";
import { DEFAULT_SETTINGS } from "~/modules/settings/schema";
import { pdfStreams, toUnicodeHas } from "./helpers";

function hasPdftotext(): boolean {
  try {
    execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function extractText(bytes: Uint8Array): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ot-invoice-"));
  try {
    const file = path.join(dir, "invoice.pdf");
    writeFileSync(file, bytes);
    return execFileSync("pdftotext", ["-layout", file, "-"], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Вигаданий інвойс: продавець і покупець з кирилицею та діакритикою, позиції — опції для кількості рядків. */
function fictionalInvoice(lines = 1, opts: { missing?: boolean } = {}): CommercialInvoice {
  return buildCommercialInvoice({
    order: {
      orderNumber: "#4321",
      currency: "EUR",
      subtotal: null,
      shippingPaid: "12.00",
      email: "fictional.buyer@example.org",
      shipFirstName: "Łucja",
      shipLastName: "Ślązak-Äßler",
      shipCompany: null,
      shipAddress1: "вул. Вигадана, 7",
      shipAddress2: "кв. 12",
      shipCity: "Чернігів",
      shipProvince: null,
      shipPostalCode: "14000",
      shipCountryCode: "UA",
      shipPhone: "+380 00 000 0007",
    },
    items: Array.from({ length: lines }, (_, i) => ({
      title: `Тримач для телефона ${i + 1}`,
      sku: `FX-${i + 1}`,
      quantity: 2,
      unitPrice: "29.90",
      currency: "EUR",
      variant: opts.missing
        ? null
        : {
            sku: `FX-${i + 1}`,
            weightGrams: 180,
            hsCode: "8714999000",
            countryOfOrigin: "UA",
            customsDescription: `Bicycle phone holder, aluminium, model ${i + 1}`,
            customsDescriptionLocal: "Тримач телефона для велосипеда",
            material: "Алюміній",
          },
    })),
    settings: {
      shipper: { ...DEFAULT_SETTINGS.shipper, companyName: "Вигадана Майстерня ТОВ", contactName: "Олена Тестова", phone: "+380 00 000 0001", email: "shop@example.org", countryCode: "UA", city: "Київ", postalCode: "01001", address1: "вул. Демонстраційна, 1", address2: "" },
      customs: DEFAULT_SETTINGS.customs,
    },
    issuedAt: new Date("2026-12-02T10:00:00Z"),
    waybillNumber: "FX000000123",
  });
}

describe("invoice PDF (pdf-lib + DejaVu Sans)", () => {
  it("one invoice: one A4 page, DejaVu (regular + bold) subset, Cyrillic and Latin diacritics in the ToUnicode map", async () => {
    const bytes = await renderInvoicePdf({ invoice: fictionalInvoice(), orderNumber: "#4321" });
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(1);
    expect(Math.round(pdf.getPage(0).getWidth())).toBe(595);
    expect(Math.round(pdf.getPage(0).getHeight())).toBe(842);
    expect(pdf.getTitle()).toBe("COMMERCIAL INVOICE INV-4321");
    const streams = pdfStreams(bytes);
    expect(streams).toMatch(/\/BaseFont\s*\/DejaVuSans-\d+/);
    for (const ch of ["Ч", "ї", "Д", "Ł", "Ś", "ą", "Ä", "ß", "—", "€"]) expect(toUnicodeHas(streams, ch), ch).toBe(true);
    // Підмножина гліфів: файл — десятки КБ, а не 1,5 МБ шрифтів.
    expect(bytes.byteLength).toBeLessThan(120_000);
  });

  it.skipIf(!hasPdftotext())("text of the PDF = fields of the print page (pdftotext)", async () => {
    const text = extractText(await renderInvoicePdf({ invoice: fictionalInvoice(), orderNumber: "#4321" }));
    for (const s of [
      "COMMERCIAL INVOICE",
      "Invoice No.",
      "INV-4321",
      "Invoice date",
      "2026-12-02",
      "Order No.",
      "#4321",
      "Waybill / AWB No.",
      "FX000000123",
      "DAP (Delivered At Place)",
      "Reason for export",
      "Seller / Exporter",
      "Вигадана Майстерня ТОВ",
      "Contact: Олена Тестова",
      "вул. Демонстраційна, 1",
      "01001 Київ",
      "Ukraine (UA)",
      "Tax ID: —",
      "Buyer / Consignee",
      "Łucja Ślązak-Äßler",
      "вул. Вигадана, 7",
      "14000 Чернігів",
      "Description of goods",
      "8714999000",
      "Тримач телефона для велосипеда",
      "Material: Алюміній",
      "SKU: FX-1",
      "€29.90",
      "€59.80",
      "180 g",
      "Total quantity",
      "Shipping charge",
      "€12.00",
      "Total (EUR)",
      "€71.80",
      "Total net weight",
      "I declare that the information on this invoice is true and correct",
      "Signature",
      "INV-4321 · Page 1 / 1",
    ]) {
      expect(text, s).toContain(s);
    }
  });

  it.skipIf(!hasPdftotext())("missing customs data → «—» (nothing invented), like the print page", async () => {
    const text = extractText(await renderInvoicePdf({ invoice: fictionalInvoice(1, { missing: true }), orderNumber: "#4321" }));
    expect(text).toMatch(/1\s+Тримач для телефона 1\s+—\s+—\s+2/);
    expect(text).toContain("Total net weight");
  });

  it("a long invoice continues on more pages; a batch puts every invoice on its own page(s); limits 1…50", async () => {
    const long = await PDFDocument.load(await renderInvoicePdf({ invoice: fictionalInvoice(40), orderNumber: "#4321" }));
    expect(long.getPageCount()).toBeGreaterThan(1);
    const entries = Array.from({ length: INVOICE_PDF_MAX_INVOICES }, (_, i) => ({
      invoice: { ...fictionalInvoice(), number: `INV-${5000 + i}` },
      orderNumber: `#${5000 + i}`,
    }));
    const batch = await PDFDocument.load(await renderInvoicesPdf(entries));
    expect(batch.getPageCount()).toBe(INVOICE_PDF_MAX_INVOICES);
    expect(batch.getTitle()).toBe("Commercial invoices");
    await expect(renderInvoicesPdf([])).rejects.toThrow(RangeError);
    await expect(renderInvoicesPdf([...entries, entries[0]!])).rejects.toThrow(RangeError);
  });

  it("a batch yields to the event loop between invoices (other requests are not blocked for the whole part; D12)", async () => {
    // Лічильник «обертів» циклу подій: кожен setImmediate — один оберт. Без поступки всі інвойси малюються за один оберт.
    let turn = 0;
    let running = true;
    const spin = () => {
      turn++;
      if (running) setImmediate(spin);
    };
    setImmediate(spin);
    const drawnAt: number[] = [];
    const entries = Array.from({ length: 5 }, (_, i) => {
      const invoice = { ...fictionalInvoice(), number: `INV-${6000 + i}` };
      let first = true;
      return {
        orderNumber: `#${6000 + i}`,
        // Перше читання інвойсу — початок його малювання.
        get invoice() {
          if (first) {
            first = false;
            drawnAt.push(turn);
          }
          return invoice;
        },
      };
    });
    try {
      const pdf = await PDFDocument.load(await renderInvoicesPdf(entries));
      expect(pdf.getPageCount()).toBe(5);
    } finally {
      running = false;
    }
    expect(drawnAt).toHaveLength(5);
    for (let i = 1; i < drawnAt.length; i++) expect(drawnAt[i], `invoice ${i + 1} drawn in a later event-loop turn`).toBeGreaterThan(drawnAt[i - 1]!);
  });

  it("control characters and very long words in data do not break the layout", async () => {
    const invoice = fictionalInvoice();
    const odd: CommercialInvoice = {
      ...invoice,
      buyer: { ...invoice.buyer, addressLines: ["Line\nwith\tcontrols", "X".repeat(300)] },
      lines: invoice.lines.map((l) => ({ ...l, description: `${"Довгийописбезпробілів".repeat(20)}` })),
    };
    const pdf = await PDFDocument.load(await renderInvoicePdf({ invoice: odd, orderNumber: "#4321" }));
    expect(pdf.getPageCount()).toBeGreaterThanOrEqual(1);
  });
});
