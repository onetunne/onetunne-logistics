/**
 * Етап 6, WP5: безпека розбору файлів імпорту (docs/stage6-design.md §7.3, §20.5) на ЗАКРІПЛЕНИХ версіях
 * read-excel-file 9.3.15 / fflate 0.8.3 / csv-parse 7.0.3: zip-бомба, неправдиві заявлені розміри, аркуш із 20 МБ
 * пробілів, мільйон рядків (XLSX і CSV), billion laughs, XXE, старий .xls, понад 10 МБ, cp1251/BOM/роздільники,
 * max_record_size. Кожен ворожий файл — відмова захистом або тайм-аут Worker-а ≤ 15 с, і ЦИКЛ ПОДІЙ НЕ БЛОКУЄТЬСЯ
 * (таймер кожні 10 мс — максимальна затримка вимірюється). Worker — той самий файл workers/xlsx-parse.mjs, що на
 * зібраному сервері (шлях від process.cwd()).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectFileKind } from "~/modules/finance-import/file-kind";
import { IMPORT_MAX_FILE_BYTES, WORKER_MAX_OLD_GENERATION_MB, WORKER_TIMEOUT_MS, ZIP_MAX_ENTRY_BYTES, ZIP_MAX_TOTAL_BYTES } from "~/modules/finance-import/limits";
import { parseUpload } from "~/modules/finance-import/parse.server";
import { readLimitedForm } from "~/modules/finance-import/upload.server";
import { isParseWorkerAvailable, parseInWorker, xlsxWorkerPath } from "~/modules/finance-import/xlsx.server";
import { guardZip } from "~/modules/finance-import/zip-guard.server";
import {
  billionLaughsSheetXml,
  falseDeclaredSizes,
  manyRowsSheetXml,
  measureLoopLag,
  spacesSheetXml,
  wideSheetXml,
  xlsxOf,
  xlsxWithSheetXml,
  xxeSheetXml,
  zipBomb,
} from "./hostile-files";

/** Максимальна допустима затримка циклу подій під час розбору ворожого файлу. */
const MAX_LAG_MS = 250;

describe("pinned library versions (hostile-file tests are tied to them)", () => {
  it("read-excel-file 9.3.15, fflate 0.8.3, csv-parse 7.0.3", () => {
    const v = (p: string) => (JSON.parse(readFileSync(path.join(process.cwd(), "node_modules", p, "package.json"), "utf8")) as { version: string }).version;
    expect(v("read-excel-file")).toBe("9.3.15");
    expect(v("fflate")).toBe("0.8.3");
    expect(v("csv-parse")).toBe("7.0.3");
  });

  it("limits and worker settings are the design values", () => {
    expect(IMPORT_MAX_FILE_BYTES).toBe(10 * 1024 * 1024);
    expect(ZIP_MAX_ENTRY_BYTES).toBe(10 * 1024 * 1024);
    expect(ZIP_MAX_TOTAL_BYTES).toBe(30 * 1024 * 1024);
    expect(WORKER_TIMEOUT_MS).toBe(15_000);
    expect(WORKER_MAX_OLD_GENERATION_MB).toBe(256);
    expect(xlsxWorkerPath()).toBe(path.join(process.cwd(), "workers/xlsx-parse.mjs"));
    expect(isParseWorkerAvailable()).toBe(true);
  });
});

describe("magic bytes and size", () => {
  it("PK\\x03\\x04 → xlsx; D0 CF 11 E0 → old .xls refused; anything else → csv", async () => {
    expect(detectFileKind(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1]))).toBe("xlsx");
    expect(detectFileKind(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1]))).toBe("xls_legacy");
    expect(detectFileKind(new TextEncoder().encode("a;b\n1;2"))).toBe("csv");
    expect(await parseUpload({ kind: "file", bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1]) })).toEqual({ ok: false, code: "legacy_xls" });
    // .xlsx-розширення не допомагає: CSV з підробленою назвою читається як CSV (тип — лише за байтами).
    const csv = await parseUpload({ kind: "file", bytes: new TextEncoder().encode("Номер ЕН;Сума\n20450000000011;10,00\n") });
    expect(csv.ok && csv.parsed.fileKind).toBe("csv");
  });

  it("> 10 MB → refused before parsing, with the size in MB; empty file refused", async () => {
    const big = new Uint8Array(IMPORT_MAX_FILE_BYTES + 1).fill(0x41);
    expect(await parseUpload({ kind: "file", bytes: big })).toEqual({ ok: false, code: "file_too_large", size: "10", max: "10" });
    const huge = new Uint8Array(14 * 1024 * 1024).fill(0x41);
    expect(await parseUpload({ kind: "file", bytes: huge })).toMatchObject({ ok: false, code: "file_too_large", size: "14" });
    expect(await parseUpload({ kind: "file", bytes: new Uint8Array(0) })).toEqual({ ok: false, code: "file_empty" });
    expect(await parseUpload({ kind: "text", text: "   " })).toEqual({ ok: false, code: "file_empty" });
  });

  it("the request body is counted BEFORE multipart parsing: Content-Length over the limit → 413; a lying Content-Length is cut by the byte counter", async () => {
    const declared = new Request("http://x/finance/shipping/import", { method: "POST", headers: { "content-length": String(20 * 1024 * 1024), "content-type": "multipart/form-data; boundary=x" }, body: "x" });
    expect(await readLimitedForm(declared)).toMatchObject({ ok: false, status: 413, size: "20" });
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 1024 * 1024;
        c.enqueue(new Uint8Array(1024 * 1024));
        if (pulled > 40 * 1024 * 1024) c.close();
      },
    });
    const lying = new Request("http://x/", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" }, body: stream, duplex: "half" } as RequestInit);
    const r = await readLimitedForm(lying);
    expect(r).toMatchObject({ ok: false, status: 413 });
    expect(pulled).toBeLessThanOrEqual(12 * 1024 * 1024);
    const form = new FormData();
    form.set("intent", "inspect");
    form.set("file", new File([new TextEncoder().encode("a;b\n")], "x.csv"));
    const ok = await readLimitedForm(new Request("http://x/", { method: "POST", body: form }));
    expect(ok.ok).toBe(true);
  });
});

describe("hostile XLSX (refusal or ≤ 15 s timeout, event loop not blocked)", () => {
  it("zip bomb (500 MB of zeros in ~0.5 MB) → refused by actual decompressed bytes", async () => {
    const bomb = zipBomb(500);
    const { result, maxLagMs, elapsedMs } = await measureLoopLag(() => parseUpload({ kind: "file", bytes: bomb }));
    expect(result).toEqual({ ok: false, code: "zip_entry_too_large" });
    expect(maxLagMs).toBeLessThan(MAX_LAG_MS);
    expect(elapsedMs).toBeLessThan(WORKER_TIMEOUT_MS);
  });

  it("false declared sizes (headers say 100 B, the sheet is 20 MB) → refused by the ACTUAL byte count", async () => {
    const liar = await falseDeclaredSizes(20 * 1024 * 1024);
    const g = await measureLoopLag(() => guardZip(liar));
    expect(g.result).toEqual({ ok: false, code: "zip_entry_too_large" });
    expect(g.maxLagMs).toBeLessThan(MAX_LAG_MS);
    // Сукупний ліміт 30 МБ: кілька записів по 9 МБ (кожен у межах) разом — відмова.
    const many = await xlsxWithSheetXml(spacesSheetXml(9 * 1024 * 1024), { "xl/worksheets/sheet2.xml": spacesSheetXml(9 * 1024 * 1024), "xl/worksheets/sheet3.xml": spacesSheetXml(9 * 1024 * 1024), "xl/worksheets/sheet4.xml": spacesSheetXml(9 * 1024 * 1024) });
    expect(await guardZip(many)).toEqual({ ok: false, code: "zip_total_too_large" });
  });

  it("a sheet with 20 MB of spaces (≈ 23 KB file) → refused, no event-loop stall", async () => {
    const spaces = await xlsxWithSheetXml(spacesSheetXml(20 * 1024 * 1024));
    expect(spaces.length).toBeLessThan(100 * 1024);
    const { result, maxLagMs } = await measureLoopLag(() => parseUpload({ kind: "file", bytes: spaces }));
    expect(result.ok).toBe(false);
    expect(maxLagMs).toBeLessThan(MAX_LAG_MS);
    // 9 МБ пробілів у межах захисту ZIP → Worker відмовляє (клітинка > 1 000 символів), цикл подій вільний.
    const nine = await xlsxWithSheetXml(spacesSheetXml(9 * 1024 * 1024));
    const w = await measureLoopLag(() => parseUpload({ kind: "file", bytes: nine }));
    expect(w.result).toEqual({ ok: false, code: "cell_too_long" });
    expect(w.maxLagMs).toBeLessThan(MAX_LAG_MS);
  });

  it("one million rows → refused (sheet over 10 MB); 60 000 rows within the zip limits → Worker refuses (> 50 000 rows)", async () => {
    const million = await xlsxWithSheetXml(manyRowsSheetXml(1_000_000));
    const a = await measureLoopLag(() => parseUpload({ kind: "file", bytes: million }));
    expect(a.result.ok).toBe(false);
    expect(a.maxLagMs).toBeLessThan(MAX_LAG_MS);
    const sixty = await xlsxWithSheetXml(manyRowsSheetXml(60_000));
    const b = await measureLoopLag(() => parseUpload({ kind: "file", bytes: sixty }));
    expect(b.result).toEqual({ ok: false, code: "too_many_rows" });
    expect(b.maxLagMs).toBeLessThan(MAX_LAG_MS);
  }, 60_000);

  it("> 200 columns → refused by the Worker", async () => {
    const wide = await xlsxWithSheetXml(wideSheetXml(250));
    expect(await parseUpload({ kind: "file", bytes: wide })).toEqual({ ok: false, code: "too_many_columns" });
  });

  it("billion laughs and XXE: no entity expansion, no local file read", async () => {
    const lol = await parseUpload({ kind: "file", bytes: await xlsxWithSheetXml(billionLaughsSheetXml()) });
    const text = JSON.stringify(lol);
    expect(text.length).toBeLessThan(10_000);
    expect(text).not.toMatch(/(lol){100}/);
    const xxe = await parseUpload({ kind: "file", bytes: await xlsxWithSheetXml(xxeSheetXml()) });
    expect(JSON.stringify(xxe)).not.toMatch(/root:/);
  });

  it("the Worker is terminated on timeout (budget forced low for the test; production budget is 15 s)", async () => {
    const sixty = await xlsxWithSheetXml(manyRowsSheetXml(40_000));
    const r = await measureLoopLag(() => parseInWorker(sixty, { kind: "xlsx", timeoutMs: 1 }));
    expect(r.result).toEqual({ ok: false, code: "timeout" });
    expect(r.elapsedMs).toBeLessThan(2_000);
    expect(r.maxLagMs).toBeLessThan(MAX_LAG_MS);
  });

  it("a normal XLSX: numeric cells keep exact digits (14-digit waybill), dates become ISO", async () => {
    const bytes = await xlsxOf([
      ["Номер ЕН", "Сума", "Дата"],
      [{ value: 20450000000011, type: Number }, { value: 1234.56, type: Number }, { value: new Date(Date.UTC(2026, 10, 10)), type: Date, format: "dd.mm.yyyy" }],
      ["2045 0000 0000 12", "700,00", "10.11.2026"],
    ]);
    const r = await parseUpload({ kind: "file", bytes });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.parsed.fileKind).toBe("xlsx");
    expect(r.parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.parsed.sheets[0]!.rows[1]).toEqual([{ n: "20450000000011" }, { n: "1234.56" }, { d: "2026-11-10" }]);
    expect(r.parsed.sheets[0]!.rows[2]).toEqual(["2045 0000 0000 12", "700,00", "10.11.2026"]);
  });
});

describe("CSV (in the Worker): encodings, BOM, delimiters, max_record_size, 1 million rows", () => {
  const enc = (s: string) => new TextEncoder().encode(s);

  it("UTF-8 with BOM; delimiter `;`, `,` or TAB from the header row", async () => {
    for (const d of [";", ",", "\t"]) {
      const r = await parseUpload({ kind: "file", bytes: enc(`﻿Номер ЕН${d}Сума\n20450000000011${d}"540,00"\n`) });
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(r.parsed.delimiter).toBe(d);
      expect(r.parsed.encoding).toBe("utf-8");
      expect(r.parsed.sheets[0]!.rows).toEqual([["Номер ЕН", "Сума"], ["20450000000011", "540,00"]]);
    }
  });

  it("Windows-1251 fallback (invalid UTF-8) is decoded and recorded", async () => {
    // «Сума» у cp1251: D1 F3 EC E0.
    const bytes = new Uint8Array([0xd1, 0xf3, 0xec, 0xe0, 0x3b, 0x4e, 0x0a, 0x31, 0x3b, 0x32, 0x0a]);
    const r = await parseUpload({ kind: "file", bytes });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.parsed.encoding).toBe("windows-1251");
      expect(r.parsed.sheets[0]!.rows[0]).toEqual(["Сума", "N"]);
    }
  });

  it("a single record over max_record_size (100 000) → refused; a quote never closed → refused", async () => {
    const long = await parseUpload({ kind: "file", bytes: enc(`a;b\n"${"x".repeat(200_000)}";1\n`) });
    expect(long).toEqual({ ok: false, code: "record_too_long" });
    const broken = await parseUpload({ kind: "file", bytes: enc('a;b\n"unterminated;1\n') });
    expect(broken.ok).toBe(false);
  });

  it("one million rows (≈ 4 MB) → refused (> 50 000) without blocking the event loop; pasted text works the same", async () => {
    const million = enc(`${"1;2\n".repeat(1_000_000)}`);
    const r = await measureLoopLag(() => parseUpload({ kind: "file", bytes: million }));
    expect(r.result).toEqual({ ok: false, code: "too_many_rows" });
    expect(r.maxLagMs).toBeLessThan(MAX_LAG_MS);
    expect(r.elapsedMs).toBeLessThan(WORKER_TIMEOUT_MS);
    const pasted = await parseUpload({ kind: "text", text: "Номер ЕН;Сума\n20450000000011;540,00\n" });
    expect(pasted.ok && pasted.parsed.fileKind).toBe("csv_text");
  });
});
