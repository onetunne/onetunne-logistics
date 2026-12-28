/**
 * Запасні методи відстеження Nova Post — чисті функції: документована відповідь → TrackingSnapshot (без мережі й бази).
 *
 * Навіщо: методи відстеження документовано лише на api.novapost.com і для номерів «4 літери + 10 цифр», а накладні з
 * українського кабінету мають 14 цифр. Коли FullTracking їх не знає, стан посилки беремо з іншого документованого методу:
 * - FullTracking і BasicTracking (GET /shipments/tracking, /shipments/tracking/history):
 *   https://api-portal.novapost.com/methods/methods/shipments/tracking-shipment.md
 * - список накладних кабінету (GET /shipments, поля status, deletedAt, onlineTracking):
 *   https://api-portal.novapost.com/methods/methods/shipments.md
 *
 * Статус ДОКУМЕНТА (Draft, ReadyToShip, Accepted, Issued, …) не доводить передачі посилки: «Accepted — Reviewed and accepted,
 * the document is ready for the next steps». Тому передачу (confirmsHandover) доводить лише код руху посилки.
 */
import { DOCUMENT_STATUS_PREFIX } from "../document-status";
import type { TrackingEvent, TrackingMarker, TrackingSnapshot, TrackingStatus } from "../types";
import { mapNovaPostTrackingCode, NOVA_POST_DOCUMENTED_TRACKING_CODES, novaPostConfirmsHandover, novaPostMarker } from "./tracking-codes";

/** Методи від найповнішого: події з назвами → коди з датами → лише останній код зі списку. `_world` — api.novapost.com. */
export const NOVA_POST_TRACKING_SOURCES = ["full", "full_world", "history", "history_world", "list"] as const;
export type NovaPostTrackingSource = (typeof NOVA_POST_TRACKING_SOURCES)[number];

/** Формат номера: ua — 14 цифр (накладна українського кабінету), world — 4 літери + 10 цифр. */
export type NovaPostNumberFormat = "ua" | "world" | "other";

const normNumber = (n: string) => n.replace(/\s+/g, "");

export function numberFormat(n: string): NovaPostNumberFormat {
  const v = normNumber(n);
  if (/^\d{14}$/.test(v)) return "ua";
  return /^[A-Z]{4}\d{10}$/.test(v) ? "world" : "other";
}

const documentedCodes: ReadonlySet<string> = new Set(NOVA_POST_DOCUMENTED_TRACKING_CODES);
/** 999 «Undetermined»: метод номер прийняв, але про посилку нічого не каже. */
const saysSomething = (code: string | null | undefined) => documentedCodes.has(code ?? "") && code !== "999";

/** Знімок має документований статус або хоч одну документовану подію (порожній запис чи «Undetermined» — не «накладну знайдено»). */
export function hasKnownStatus(s: TrackingSnapshot): boolean {
  return s.basis === "document" || saysSomething(s.carrierStatusCode) || s.events.some((e) => saysSomething(e.code));
}

/** Знімок доводить, що посилка вже в мережі перевізника. */
export function provesMovement(s: TrackingSnapshot): boolean {
  return s.confirmsHandover === true || s.events.some((e) => e.confirmsHandover === true);
}

const obj = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const text = (v: unknown, max = 200): string | null => {
  const s = typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
  return s === "" ? null : s.slice(0, max);
};

/** Найбільша різниця часових поясів: місцевий час без зони, прочитаний як UTC, може «випередити» нас на стільки. */
const ZONE_SKEW_MS = 14 * 3_600_000;

/**
 * Дата без зони — UTC (як parseDate у mapping.ts). Майбутня дата в межах часових поясів — це «зараз»; пізніша — запланована
 * подія, а не факт: null (не доказ руху; коли час настане, наступне опитування прочитає її як звичайну).
 */
function dateOf(value: unknown, now: Date): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let v = value.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v)) v = `${v.replace(" ", "T")}Z`;
  const d = new Date(v);
  if (Number.isNaN(d.getTime()) || d.getTime() - now.getTime() > ZONE_SKEW_MS) return null;
  return d > now ? now : d;
}

export interface SourceAnswer {
  snapshots: TrackingSnapshot[];
  /** Тіло не має документованої форми → метод не відповів (НЕ «номер невідомий»). */
  malformed: boolean;
  /** У відповіді є чужі номери: фільтр за номерами не спрацював. */
  foreign: boolean;
  lastPage: number | null;
}
const MALFORMED: SourceAnswer = { snapshots: [], malformed: true, foreign: false, lastPage: null };

/** GET /shipments/tracking/history → items[].{number, history_tracking[].{code, code_name, country_code, settlement, date}}. */
export function readTrackingHistory(body: unknown, requested: readonly string[], source: NovaPostTrackingSource, now: Date): SourceAnswer {
  const items = obj(body)?.items;
  if (!Array.isArray(items)) return MALFORMED;
  const wanted = new Map(requested.map((n) => [normNumber(n), n]));
  const rowsOf = new Map<string, Record<string, unknown>[]>();
  let foreign = false;
  for (const raw of items) {
    const it = obj(raw);
    const number = text(it?.number, 64);
    if (!it || !number) continue;
    const key = normNumber(number);
    if (!wanted.has(key)) {
      foreign = true;
      continue;
    }
    const rows = Array.isArray(it.history_tracking) ? it.history_tracking.map(obj).filter((r): r is Record<string, unknown> => r !== null) : [];
    rowsOf.set(key, [...(rowsOf.get(key) ?? []), ...rows]);
  }
  const snapshots: TrackingSnapshot[] = [];
  for (const [key, original] of wanted) {
    const events: TrackingEvent[] = [];
    for (const r of rowsOf.get(key) ?? []) {
      const code = text(r.code, 10);
      const occurredAt = dateOf(r.date, now);
      if (!code || !occurredAt) continue;
      events.push({
        status: mapNovaPostTrackingCode(code),
        code,
        occurredAt,
        // country_code тут — «country code for the place where tracking status was created», тобто місце події.
        location: [text(r.settlement), text(r.country_code, 2)].filter(Boolean).join(", ") || null,
        description: text(r.code_name),
        eventType: null,
        confirmsHandover: novaPostConfirmsHandover(code),
        marker: novaPostMarker(code),
      });
    }
    if (events.length === 0) continue; // номер без жодного запису — не «знайдено»
    events.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const last = events[events.length - 1]!;
    snapshots.push({
      waybillNumber: original,
      status: last.status,
      carrierStatusCode: last.code,
      carrierStatusText: last.description,
      statusAt: last.occurredAt,
      events,
      confirmsHandover: last.confirmsHandover === true,
      marker: last.marker ?? null,
      source,
      basis: "movement",
    });
  }
  return { snapshots, malformed: false, foreign, lastPage: null };
}

/** Стани документа, за яких посилка ще не може бути в мережі перевізника. */
const PRE_TRANSIT_DOCUMENTS: ReadonlySet<string> = new Set(["draft", "readytoship", "deleted"]);
/** Коди видачі, які документація Light Return називає разом зі станом документа: «Issued (9, 10, 11, 106)». */
const ISSUED_CODES: ReadonlySet<string> = new Set(["9", "10", "11", "106"]);
/** Коди без руху: 1 «Ready to send», 2 «Deleted», 999 — сам по собі нічого не каже про посилку. */
const NO_MOVEMENT_CODES: ReadonlySet<string> = new Set(["1", "2", "999"]);

/** Рядок списку накладних → знімок. Читаються ЛИШЕ status, deletedAt та onlineTracking (дані одержувача — ніколи). */
export function listRowSnapshot(raw: Record<string, unknown>, waybillNumber: string, now: Date): TrackingSnapshot | null {
  const doc = text(raw.status, 40);
  const docKey = (doc ?? "").toLowerCase();
  const deletedAt = text(raw.deletedAt, 40);
  // v1.0 — snake_case, v2.0 — camelCase; порожній масив — руху ще немає.
  const online = obj(raw.onlineTracking);
  const code = text(online?.tracking_status_code ?? online?.trackingStatusCode, 10);
  const label = text(online?.short_description ?? online?.shortDescription);
  const at = dateOf(online?.tracking_update_date ?? online?.trackingUpdateDate, now);

  const document = (status: TrackingStatus, marker: TrackingMarker | null = null, statusAt: Date | null = null): TrackingSnapshot => ({
    waybillNumber,
    status,
    carrierStatusCode: doc ? `${DOCUMENT_STATUS_PREFIX}${doc}` : null,
    carrierStatusText: null,
    statusAt,
    events: [],
    confirmsHandover: false,
    marker,
    source: "list",
    basis: "document",
  });
  // «Видалено» — лише обидві документовані ознаки разом (сам deletedAt буває і в чинної накладної — зауваження v2.0).
  if (docKey === "deleted" && deletedAt) return document("cancelled", null, dateOf(deletedAt, now));
  if (docKey === "returned") return document("exception", "return_shipment");
  if (docKey === "utilized") return document("exception", "utilization");
  if (!code || !documentedCodes.has(code) || NO_MOVEMENT_CODES.has(code)) return doc || code ? document("created") : null;

  // Доказ передачі: документований код руху + дата + документ не «чернетка / готовий до відправки / видалений».
  const proof = novaPostConfirmsHandover(code) && at !== null && doc !== null && !PRE_TRANSIT_DOCUMENTS.has(docKey);
  let status = mapNovaPostTrackingCode(code);
  // «Доставлено» — остаточний статус (опитування припиняється): список має підтвердити його двічі — кодом і станом Issued.
  if (status === "delivered" && !(ISSUED_CODES.has(code) && docKey === "issued")) status = "unknown";
  const marker = novaPostMarker(code);
  return {
    waybillNumber,
    status,
    carrierStatusCode: code,
    carrierStatusText: label,
    statusAt: at,
    events: at ? [{ status, code, occurredAt: at, location: null, description: label, eventType: null, confirmsHandover: proof, marker }] : [],
    confirmsHandover: proof,
    marker,
    source: "list",
    basis: "movement",
  };
}

/** GET /shipments → знімки лише запитаних номерів. */
export function readShipmentList(body: unknown, requested: readonly string[], now: Date): SourceAnswer {
  const b = obj(body);
  if (!b || !Array.isArray(b.items)) return MALFORMED;
  const wanted = new Map(requested.map((n) => [normNumber(n), n]));
  const found = new Map<string, TrackingSnapshot>();
  let foreign = false;
  for (const raw of b.items) {
    const it = obj(raw);
    const number = text(it?.number, 64);
    if (!it || !number) continue;
    const key = normNumber(number);
    const original = wanted.get(key);
    if (original === undefined) {
      foreign = true;
      continue;
    }
    const s = listRowSnapshot(it, original, now);
    if (s && !found.has(key)) found.set(key, s);
  }
  const last = b.last_page ?? b.lastPage;
  return { snapshots: [...found.values()], malformed: false, foreign, lastPage: typeof last === "number" && Number.isInteger(last) ? last : null };
}
