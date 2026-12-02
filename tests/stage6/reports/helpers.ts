/**
 * Етап 6, WP10 (тести): розбір файлів експорту фінансів — CSV (RFC 4180, «;»/«,», BOM, CRLF) і XLSX (fflate: workbook,
 * sharedStrings, аркуші; тип клітинки, формули). Незалежно від коду експорту — щоб тести перераховували суми з файлів.
 */
import { strFromU8, unzipSync } from "fflate";

/** CSV → рядки (масиви клітинок як тексту). BOM прибирається; лапки — за RFC 4180. */
export function parseCsv(text: string, separator: ";" | ","): string[][] {
  const src = text.startsWith("﻿") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === separator) {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && src[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** CSV → об'єкти за заголовком. */
export function csvObjects(text: string, separator: ";" | ","): Array<Record<string, string>> {
  const [header, ...rows] = parseCsv(text, separator);
  return rows.map((r) => Object.fromEntries(header!.map((h, i) => [h, r[i] ?? ""])));
}

export interface XlsxCell {
  ref: string;
  /** s — текст (shared string), n — число, b — булеве, str/inlineStr — текст. */
  type: string;
  value: string;
  /** Клітинка містить формулу (<f>) — НІКОЛИ не має бути. */
  formula: boolean;
  style: string | null;
}

export interface XlsxBook {
  sheets: string[];
  /** Аркуш → рядки клітинок (за номером рядка, порожні клітинки пропущено). */
  rows: Record<string, XlsxCell[][]>;
  rawSheets: Record<string, string>;
  styles: string;
}

const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

export function readXlsx(body: Uint8Array): XlsxBook {
  const files = unzipSync(body);
  const wb = strFromU8(files["xl/workbook.xml"]!);
  const rels = strFromU8(files["xl/_rels/workbook.xml.rels"]!);
  const shared = files["xl/sharedStrings.xml"] ? [...strFromU8(files["xl/sharedStrings.xml"]).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => decode([...m[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]!).join(""))) : [];
  const sheets: string[] = [];
  const rows: Record<string, XlsxCell[][]> = {};
  const rawSheets: Record<string, string> = {};
  for (const m of wb.matchAll(/<sheet [^>]*name="([^"]+)"[^>]*r:id="([^"]+)"|<sheet [^>]*r:id="([^"]+)"[^>]*name="([^"]+)"/g)) {
    const name = decode(m[1] ?? m[4]!);
    const rid = m[2] ?? m[3]!;
    const target = new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Id="${rid}"`).exec(rels);
    const path = `xl/${(target?.[1] ?? target?.[2] ?? "").replace(/^\/?xl\//, "")}`;
    const xml = strFromU8(files[path]!);
    sheets.push(name);
    rawSheets[name] = xml;
    rows[name] = [...xml.matchAll(/<row [^>]*>([\s\S]*?)<\/row>/g)].map((r) =>
      [...r[1]!.matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => {
        const attrs = c[2] ?? "";
        const inner = c[3] ?? "";
        const type = /t="([^"]+)"/.exec(attrs)?.[1] ?? "n";
        const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner)?.[1] ?? "";
        return {
          ref: c[1]!,
          type,
          value: type === "s" ? (shared[Number(v)] ?? "") : decode(v),
          formula: /<f[\s>]/.test(inner),
          style: /s="(\d+)"/.exec(attrs)?.[1] ?? null,
        };
      }),
    );
  }
  return { sheets, rows, rawSheets, styles: files["xl/styles.xml"] ? strFromU8(files["xl/styles.xml"]) : "" };
}

/** Аркуш → об'єкти за першим рядком (ключі стовпців); значення — текст клітинки. */
export function sheetObjects(book: XlsxBook, sheet: string): Array<Record<string, XlsxCell>> {
  const [header, ...rest] = book.rows[sheet] ?? [];
  const col = (ref: string) => ref.replace(/\d+$/, "");
  const keys = new Map((header ?? []).map((c) => [col(c.ref), c.value]));
  return rest.map((r) => Object.fromEntries(r.map((c) => [keys.get(col(c.ref)) ?? col(c.ref), c])));
}

/** Десятковий рядок CSV (кома або крапка) → соті (BigInt); порожньо → null. */
export function csvMinor(v: string | undefined): bigint | null {
  if (v === undefined || v === "") return null;
  const n = v.replace(",", ".");
  if (!/^-?\d+(\.\d+)?$/.test(n)) throw new Error(`not a decimal: ${v}`);
  const neg = n.startsWith("-");
  const [i, f = ""] = n.replace("-", "").split(".");
  const minor = BigInt(i!) * 100n + BigInt((f + "00").slice(0, 2));
  return neg ? -minor : minor;
}

export const decToMinor = (v: string | null | undefined): bigint | null => (v === null || v === undefined ? null : csvMinor(v));
