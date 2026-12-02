/**
 * Етап 6, S5 (R6-22): дочірній процес тесту пам'яті експорту (tests/stage6/reports/export-memory.test.ts).
 * Запуск: node --max-old-space-size=<МБ> --import tsx export-memory-child.ts <xlsx|csv> <рядків> <баласт МБ>.
 * Утримує «баласт» (≈ купа самого застосунку: модулі, кеші) і будує файл з таблиці розкладки `entries`
 * (33 стовпці: 13 основних + 11 курсових + 9 службових; курси — спільні об'єкти книги курсів, як у справжньому експорті).
 * Друкує JSON {ok, bytes, heapMB}; нестача пам'яті V8 — аварійне завершення процесу (це й перевіряє тест).
 * Дані вигадані.
 */
import { buildXlsx, tableToCsv, type ExportColumn, type ExportTable } from "~/modules/finance-reports/export-file.server";

const [format = "xlsx", rowsArg = "1000", ballastArg = "0"] = process.argv.slice(2);
const count = Number(rowsArg);
const ballastMb = Number(ballastArg);

// Баласт: масиви чисел з рухомою комою (PACKED_DOUBLE, 8 байт на елемент у купі V8) — 1 МБ на одиницю, досяжні до кінця.
const ballast: number[][] = [];
for (let i = 0; i < ballastMb; i++) ballast.push(Array.from({ length: 131_072 }, (_, k) => k + 0.5));

interface Rate {
  id: string;
  date: string;
  rate: string;
  source: string;
  version: number;
}
interface Row {
  id: string;
  recognizedOn: string;
  originalOn: string;
  fxOn: string;
  category: string;
  amount: string;
  currency: string;
  orderNumber: string;
  country: string;
  sourceType: string;
  sourceId: string;
  key: string;
  isLate: boolean;
  isLateCompletion: boolean;
  reversesEntryId: string | null;
  converted: string | null;
  rateX: Rate;
  rateR: Rate | null;
}

const hex = (n: number, len: number) => n.toString(16).padStart(len, "0").slice(-len);
const uuid = (n: number, salt: number) => `${hex(n * 2654435761 + salt, 8)}-${hex(n, 4)}-4${hex(n + salt, 3)}-8${hex(n * 7, 3)}-${hex(n * 31 + salt, 12)}`;
const day = (i: number) => {
  const d = new Date(Date.UTC(2026, 0, 1 + (i % 330)));
  return d.toISOString().slice(0, 10);
};
const rates: Rate[] = Array.from({ length: 331 }, (_, i) => ({ id: uuid(i, 7), date: day(i), rate: (44.1234 + i / 1000).toFixed(6), source: "nbu", version: 1 }));
const categories = ["sales_product", "cogs", "shipping_cost", "payment_fees", "packaging", "refund_product"];

const rows: Row[] = [];
for (let i = 0; i < count; i++) {
  const d = day(i);
  const amount = `${i % 6 === 0 ? "" : "-"}${(i % 9999) + 1}.${String(i % 100).padStart(2, "0")}`;
  rows.push({
    id: uuid(i, 1),
    recognizedOn: d,
    originalOn: d,
    fxOn: d,
    category: categories[i % 6]!,
    amount,
    currency: i % 3 === 0 ? "UAH" : "EUR",
    orderNumber: `#${100000 + Math.floor(i / 11)}`,
    country: "DE",
    sourceType: "shopify_transaction",
    sourceId: uuid(i, 2),
    key: `fin:shopify:tx:${uuid(i, 3)}:${categories[i % 6]}:g1`,
    isLate: false,
    isLateCompletion: false,
    reversesEntryId: null,
    converted: i % 3 === 0 ? amount : `${amount}9`.replace(/\.(\d\d)\d$/, ".$1"),
    rateX: rates[i % 330]!,
    rateR: null,
  });
}

const col = (key: string, kind: ExportColumn<Row>["kind"], value: ExportColumn<Row>["value"]): ExportColumn<Row> => ({ key, kind, value });
const columns: ExportColumn<Row>[] = [
  col("entry_id", "code", (r) => r.id),
  col("recognized_on", "date", (r) => r.recognizedOn),
  col("original_on", "date", (r) => r.originalOn),
  col("fx_on", "date", (r) => r.fxOn),
  col("category", "code", (r) => r.category),
  col("category_name", "text", (r) => (r.category === "sales_product" ? "Продаж товарів" : "Собівартість / витрати замовлення")),
  col("kind", "code", (r) => (r.category === "sales_product" ? "revenue" : "expense")),
  col("pnl_line", "code", (r) => (r.category === "sales_product" ? "NR" : "D")),
  col("affects_profit", "bool", () => true),
  col("amount", "money", (r) => r.amount),
  col("currency", "code", (r) => r.currency),
  col("converted_amount", "money", (r) => r.converted),
  col("reporting_currency", "code", () => "UAH"),
  col("rate_date", "date", (r) => r.rateX.date),
  col("rate_x", "rate", (r) => (r.currency === "UAH" ? null : r.rateX.rate)),
  col("rate_x_id", "code", (r) => (r.currency === "UAH" ? null : r.rateX.id)),
  col("rate_x_source", "code", (r) => (r.currency === "UAH" ? null : r.rateX.source)),
  col("rate_x_version", "int", (r) => (r.currency === "UAH" ? null : r.rateX.version)),
  col("rate_x_date", "date", (r) => (r.currency === "UAH" ? null : r.rateX.date)),
  col("rate_r", "rate", (r) => r.rateR?.rate ?? null),
  col("rate_r_id", "code", (r) => r.rateR?.id ?? null),
  col("rate_r_source", "code", (r) => r.rateR?.source ?? null),
  col("rate_r_version", "int", (r) => r.rateR?.version ?? null),
  col("fallback", "bool", () => false),
  col("order_number", "code", (r) => r.orderNumber),
  col("country", "code", (r) => r.country),
  col("source_type", "code", (r) => r.sourceType),
  col("source_id", "code", (r) => r.sourceId),
  col("idempotency_key", "code", (r) => r.key),
  col("is_late", "bool", (r) => r.isLate),
  col("is_late_completion", "bool", (r) => r.isLateCompletion),
  col("reverses_entry_id", "code", (r) => r.reversesEntryId),
  col("state", "code", (r) => (r.converted === null ? "no_rate" : "converted")),
];
const table: ExportTable<Row> = { sheet: "entries", columns, rows, truncated: false };
const body = format === "csv" ? tableToCsv(table, "semicolon") : await buildXlsx([table as unknown as ExportTable<unknown>], { sheet: "Notes", lines: [["Dataset", "entries"]] });
console.log(
  JSON.stringify({
    ok: true,
    columns: columns.length,
    rows: rows.length,
    bytes: typeof body === "string" ? body.length : body.byteLength,
    ballast: ballast.length,
    heapMB: Math.round(process.memoryUsage().heapUsed / 1e6),
  }),
);
