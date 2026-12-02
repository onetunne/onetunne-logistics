/**
 * Етап 6, WP5: генератори файлів для тестів імпорту (docs/stage6-design.md §20.5) — справжній XLSX (write-excel-file) і
 * «ворожі» варіанти тієї самої структури: аркуш із 20 МБ пробілів, мільйон рядків, zip-бомба, неправдиві заявлені
 * розміри, billion laughs, XXE. Усе — вигадані дані без персональних даних.
 */
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import writeXlsxFile, { type SheetData } from "write-excel-file/node";

export async function xlsxOf(rows: SheetData, sheet = "Рахунок"): Promise<Uint8Array> {
  const buf = await writeXlsxFile(rows, { sheet }).toBuffer();
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Той самий XLSX, у якому замінено XML першого аркуша (і, за потреби, додано / змінено інші записи). */
export async function xlsxWithSheetXml(sheetXml: string | Uint8Array, extra: Record<string, string | Uint8Array> = {}): Promise<Uint8Array> {
  const base = unzipSync(await xlsxOf([["A"]]));
  const files: Zippable = {};
  for (const [name, data] of Object.entries(base)) files[name] = data;
  files["xl/worksheets/sheet1.xml"] = typeof sheetXml === "string" ? strToU8(sheetXml) : sheetXml;
  for (const [name, data] of Object.entries(extra)) files[name] = typeof data === "string" ? strToU8(data) : data;
  return zipSync(files, { level: 9 });
}

const SHEET_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>';
const SHEET_TAIL = "</sheetData></worksheet>";

/** Аркуш з однією inline-клітинкою, що містить `n` пробілів між літерами (≈ n байтів XML). */
export function spacesSheetXml(n: number): Uint8Array {
  const head = strToU8(`${SHEET_HEAD}<row r="1"><c r="A1" t="inlineStr"><is><t xml:space="preserve">a`);
  const tail = strToU8(`b</t></is></c></row>${SHEET_TAIL}`);
  const out = new Uint8Array(head.length + n + tail.length);
  out.set(head, 0);
  out.fill(0x20, head.length, head.length + n);
  out.set(tail, head.length + n);
  return out;
}

/** Аркуш з `rows` рядками по одній числовій клітинці. */
export function manyRowsSheetXml(rows: number): Uint8Array {
  const parts: string[] = [SHEET_HEAD];
  for (let i = 1; i <= rows; i++) parts.push(`<row r="${i}"><c r="A${i}"><v>${i}</v></c></row>`);
  parts.push(SHEET_TAIL);
  return strToU8(parts.join(""));
}

/** Аркуш з одним рядком із `cols` клітинок. */
export function wideSheetXml(cols: number): string {
  const cells: string[] = [];
  const name = (i: number) => {
    let s = "";
    for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return s;
  };
  for (let i = 0; i < cols; i++) cells.push(`<c r="${name(i)}1"><v>${i}</v></c>`);
  return `${SHEET_HEAD}<row r="1">${cells.join("")}</row>${SHEET_TAIL}`;
}

/** Billion laughs: вкладені сутності (DTD). */
export function billionLaughsSheetXml(): string {
  const ents = ['<!ENTITY lol "lol">'];
  for (let i = 1; i <= 9; i++) ents.push(`<!ENTITY lol${i} "${`&lol${i === 1 ? "" : i - 1};`.repeat(10)}">`);
  return `<?xml version="1.0"?><!DOCTYPE worksheet [${ents.join("")}]><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&lol9;</t></is></c></row>${SHEET_TAIL}`;
}

/** XXE: зовнішня сутність на локальний файл. */
export function xxeSheetXml(): string {
  return `<?xml version="1.0"?><!DOCTYPE worksheet [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&xxe;</t></is></c></row>${SHEET_TAIL}`;
}

/** Zip-бомба: запис із `mb` МБ нулів (стискається ~1000:1). */
export function zipBomb(mb: number): Uint8Array {
  return zipSync({ "xl/worksheets/sheet1.xml": new Uint8Array(mb * 1024 * 1024) }, { level: 9 });
}

/**
 * Неправдиві розміри: справжній XLSX, у локальних заголовках і центральному каталозі якого «розпакований розмір»
 * аркуша замінено на 100 байтів (фактично — `realBytes` пробілів).
 */
export async function falseDeclaredSizes(realBytes: number): Promise<Uint8Array> {
  const zip = await xlsxWithSheetXml(spacesSheetXml(realBytes));
  const out = zip.slice();
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const target = "xl/worksheets/sheet1.xml";
  for (let i = 0; i + 46 < out.length; i++) {
    const sig = view.getUint32(i, true);
    if (sig === 0x04034b50) {
      const nameLen = view.getUint16(i + 26, true);
      if (strFromU8(out.subarray(i + 30, i + 30 + nameLen)) === target) view.setUint32(i + 22, 100, true);
    } else if (sig === 0x02014b50) {
      const nameLen = view.getUint16(i + 28, true);
      if (strFromU8(out.subarray(i + 46, i + 46 + nameLen)) === target) view.setUint32(i + 24, 100, true);
    }
  }
  return out;
}

/** Затримка циклу подій під час виконання `fn` (максимальна, мс) — таймер кожні 10 мс. */
export async function measureLoopLag<T>(fn: () => Promise<T>): Promise<{ result: T; maxLagMs: number; elapsedMs: number }> {
  let maxLag = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxLag = Math.max(maxLag, now - last - 10);
    last = now;
  }, 10);
  const started = performance.now();
  try {
    const result = await fn();
    const elapsedMs = performance.now() - started;
    // Останній інтервал після завершення.
    await new Promise((r) => setTimeout(r, 15));
    return { result, maxLagMs: Math.max(0, maxLag), elapsedMs };
  } finally {
    clearInterval(timer);
  }
}
