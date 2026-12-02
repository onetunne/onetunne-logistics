/**
 * Етап 6, WP5: тип файлу за «магічними» байтами (docs/stage6-design.md §7.3), не за розширенням чи заголовком
 * браузера: `PK\x03\x04` → XLSX; `D0 CF 11 E0` (OLE, старий .xls) → відмова «збережіть як .xlsx»; інакше CSV.
 */
export type DetectedFileKind = "xlsx" | "csv" | "xls_legacy";

export function detectFileKind(bytes: Uint8Array): DetectedFileKind {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return "xlsx";
  if (bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return "xls_legacy";
  return "csv";
}

/** Розмір для повідомлення «Файл завеликий (14 МБ)»: МБ з одним знаком (без «,0»), десятковий рядок. */
export function megabytes(bytes: number): string {
  const tenths = Math.round((Math.max(0, bytes) * 10) / (1024 * 1024));
  return tenths % 10 === 0 ? String(tenths / 10) : (tenths / 10).toFixed(1);
}
