/**
 * Перевірка захисту від дублікатів (накладні, повідомлення Telegram) в умовах Render: під час розгортання новий екземпляр
 * стартує ДО зупинки старого, тож недовго ДВА обробники черги працюють з однією базою PostgreSQL; безкоштовний
 * екземпляр можуть перезапустити будь-коли (процес гине посеред виклику перевізника чи Telegram).
 *
 * Помічники:
 * - FakeCarrierBackend / StrictCarrier — вигаданий «сервер перевізника», СПІЛЬНИЙ для всіх екземплярів застосунку, і
 *   адаптер кожного екземпляра до нього. На відміну від тестового перевізника демо (sandbox ідемпотентний за reference і
 *   маскував би повторне створення), він НЕ ідемпотентний: кожен виклик createShipment — нова накладна (як Nova Post, де
 *   пошук за clientOrder неавторитетний). Пошук за reference — неавторитетний; скасування вже скасованої — «скасовано»
 *   (як 422 shipment_was_deleted у Nova Post). Нічого не надсилається в мережу.
 * - openSecondInstance — другий пул з'єднань до тієї самої тимчасової бази (другий екземпляр сервера).
 * - latch / waitFor — детерміновані переплетення паралельних запитів.
 * Дані вигадані.
 */
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { openPostgres, type DatabaseHandle } from "~/db/client.server";
import { createCarrierRegistry } from "~/integrations/carriers/registry";
import {
  CarrierError,
  type CarrierAdapter,
  type CarrierCapabilities,
  type CarrierRegistry,
  type CreateShipmentRequest,
  type CreatedShipment,
  type LookupResult,
} from "~/integrations/carriers/types";
import { orderLineItems, orders } from "~/db/schema";
import type { TestEnv } from "../../helpers";

export const PG = Boolean(process.env.TEST_DATABASE_URL);

/** Номери накладних унікальні в межах процесу (у базі — унікальний індекс перевізник + номер). */
let waybillSeq = 0;
const RUN = randomBytes(3).toString("hex").toUpperCase();

export interface FakeShipment {
  reference: string;
  orderNumber: string;
  waybillNumber: string;
  carrierShipmentId: string;
  createdAt: Date;
  cancelled: boolean;
}

/** «Сервер перевізника»: один на тест, спільний для адаптерів усіх екземплярів застосунку. */
export class FakeCarrierBackend {
  readonly shipments: FakeShipment[] = [];
  /** reference кожного виклику createShipment (у порядку викликів). */
  readonly createCalls: string[] = [];
  readonly cancelCalls: string[] = [];
  readonly lookupCalls: string[] = [];
  /** false — пошук за reference «не бачить» накладну (неавторитетний пошук: не та сторінка, затримка індексації). */
  lookupVisible = true;

  create(req: CreateShipmentRequest): FakeShipment {
    this.createCalls.push(req.reference);
    const n = ++waybillSeq;
    const s: FakeShipment = {
      reference: req.reference,
      orderNumber: req.orderNumber,
      waybillNumber: `FAKE${RUN}${String(n).padStart(6, "0")}`,
      carrierShipmentId: `fake-${RUN}-${n}`,
      createdAt: new Date(),
      cancelled: false,
    };
    this.shipments.push(s);
    return s;
  }

  /** Активні (не скасовані) накладні замовлення у перевізника. */
  activeOf(orderNumber: string): FakeShipment[] {
    return this.shipments.filter((s) => s.orderNumber === orderNumber && !s.cancelled);
  }

  /** Скільки разів у перевізника створювали накладну для замовлення. */
  createdFor(orderNumber: string): number {
    return this.shipments.filter((s) => s.orderNumber === orderNumber).length;
  }
}

export type AfterCreate = "ok" | "timeout" | "hang";

export interface StrictHooks {
  /** Перед створенням у перевізника (затримка / бар'єр). */
  beforeCreate?: (req: CreateShipmentRequest, call: number) => Promise<void>;
  /**
   * Після створення в перевізника: ok — відповідь дійшла; timeout — відповідь загублено (тайм-аут / обрив після
   * відправки → CarrierError unknown_outcome); hang — процес «помер» посеред виклику (обіцянка не завершується ніколи).
   */
  afterCreate?: (req: CreateShipmentRequest, call: number) => AfterCreate | Promise<AfterCreate>;
  /** Перед скасуванням у перевізника (затримка / бар'єр). */
  beforeCancel?: (waybillNumber: string, call: number) => Promise<void>;
}

const CAPABILITIES: CarrierCapabilities = {
  rates: false,
  availability: false,
  createShipment: true,
  updateShipment: false,
  cancelShipment: true,
  documents: false,
  tracking: false,
  returns: false,
  findByReference: true,
  referenceLookupAuthoritative: false,
};

function toCreated(s: FakeShipment): CreatedShipment {
  return { carrierShipmentId: s.carrierShipmentId, waybillNumber: s.waybillNumber, trackingNumber: s.waybillNumber, createdAt: s.createdAt };
}

/** Адаптер одного екземпляра застосунку до спільного FakeCarrierBackend. */
export class StrictCarrier implements CarrierAdapter {
  readonly code = "strict";
  readonly displayName = "Strict fake carrier";
  readonly capabilities = CAPABILITIES;
  private creates = 0;
  private cancels = 0;

  constructor(
    readonly backend: FakeCarrierBackend,
    readonly hooks: StrictHooks = {},
    /** live — справжній перевізник для правил застосунку (лише справжні дані, перевірка кабінету); мережі все одно немає. */
    readonly mode: CarrierAdapter["mode"] = "test",
  ) {}

  async createShipment(req: CreateShipmentRequest): Promise<CreatedShipment> {
    const call = this.creates++;
    await this.hooks.beforeCreate?.(req, call);
    const s = this.backend.create(req);
    const next = (await this.hooks.afterCreate?.(req, call)) ?? "ok";
    if (next === "timeout") throw new CarrierError("unknown_outcome", this.code, "response lost after the request was sent (test)");
    if (next === "hang") return new Promise<CreatedShipment>(() => {});
    return toCreated(s);
  }

  async findShipmentByReference(reference: string): Promise<LookupResult> {
    this.backend.lookupCalls.push(reference);
    const s = this.backend.lookupVisible ? this.backend.shipments.find((x) => x.reference === reference && !x.cancelled) : undefined;
    if (s) return { found: true, cancelled: false, shipment: toCreated(s) };
    return { found: false, authoritative: false };
  }

  async cancelShipment(waybillNumber: string): Promise<{ cancelled: boolean }> {
    const call = this.cancels++;
    this.backend.cancelCalls.push(waybillNumber);
    await this.hooks.beforeCancel?.(waybillNumber, call);
    const s = this.backend.shipments.find((x) => x.waybillNumber === waybillNumber);
    if (!s) throw new CarrierError("rejected", this.code, "shipment not found (test)");
    s.cancelled = true;
    return { cancelled: true };
  }
}

export function strictRegistry(carrier: StrictCarrier): CarrierRegistry {
  return createCarrierRegistry([carrier], carrier.code);
}

/** Другий екземпляр сервера: окремий пул з'єднань до тієї самої тимчасової бази (без міграцій). Закривати ДО env.close(). */
export async function openSecondInstance(env: TestEnv): Promise<DatabaseHandle> {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) throw new Error("TEST_DATABASE_URL is required");
  const result = (await env.handle.db.execute(sql`select current_database() as name`)) as unknown as { rows?: Array<{ name: string }> };
  const name = result.rows?.[0]?.name;
  if (!name) throw new Error("current_database() returned nothing");
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return openPostgres(url.toString(), { migrate: false });
}

/** Одноразовий бар'єр: wait() чекає, доки хтось не викличе open(). */
export function latch() {
  let release!: () => void;
  let opened = false;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    wait: () => promise,
    open: () => {
      opened = true;
      release();
    },
    get opened() {
      return opened;
    },
  };
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Чекає умову (опитування кожні 10 мс), інакше помилка за timeoutMs. */
export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 10_000, what = "condition"): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Рядки результату db.execute (node-postgres / PGlite). */
export function rowsOf<T = Record<string, unknown>>(result: unknown): T[] {
  const r = result as { rows?: T[] } | T[];
  return Array.isArray(r) ? r : (r.rows ?? []);
}

/**
 * Копії перевірених демо-замовлень (рядок замовлення + позиції, новий номер, без id Shopify) — ті самі вигадані дані,
 * тож перевірка даних дає той самий результат. Повертає id нових замовлень.
 */
export async function cloneOrders(env: TestEnv, sourceIds: readonly string[], copies: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < copies; i++) {
    const sourceId = sourceIds[i % sourceIds.length]!;
    const [src] = await env.handle.db.select().from(orders).where(eq(orders.id, sourceId));
    if (!src) throw new Error("source order not found");
    const { id: _id, shopifyOrderId: _shopify, orderNumber, ...rest } = src;
    const [row] = await env.handle.db
      .insert(orders)
      .values({ ...rest, orderNumber: `${orderNumber}${String(i + 1).padStart(2, "0")}` })
      .returning({ id: orders.id });
    const lines = await env.handle.db.select().from(orderLineItems).where(eq(orderLineItems.orderId, sourceId));
    if (lines.length > 0) {
      await env.handle.db.insert(orderLineItems).values(lines.map(({ id: _line, orderId: _order, ...l }) => ({ ...l, orderId: row!.id })));
    }
    out.push(row!.id);
  }
  return out;
}
