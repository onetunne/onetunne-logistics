/**
 * Який метод відстеження перевізника працює для накладних магазину (state.nova_post_tracking, app-state.server.ts):
 * після перезапуску сервера він використовується одразу, а власник бачить у «Готовності до запуску» та «Налаштуваннях»,
 * звідки надходять статуси. Без номерів накладних і персональних даних. Збій запису чи читання відстеженню не заважає.
 */
import type { CarrierAdapter, TrackingMethodState, TrackingSnapshot } from "~/integrations/carriers/types";
import { logger } from "~/lib/logger.server";
import { readAppState, writeAppState, type AppStateSlot } from "~/modules/settings/app-state.server";
import { boundShop } from "~/modules/shopify-sync/store-binding.server";
import type { ServiceContext } from "~/server/types";

export const TRACKING_SOURCE_FORMAT = 1;

export interface TrackingSourceReport extends TrackingMethodState {
  /** Остання відповідь перевізника: робоче опитування (poll) чи перевірка на номерах кабінету (check). */
  last: { at: string; requested: number; found: number; origin: "poll" | "check" } | null;
}

type StateContext = Pick<ServiceContext, "db" | "mode">;

async function slotOf(ctx: StateContext): Promise<AppStateSlot> {
  return { key: "state.nova_post_tracking", format: TRACKING_SOURCE_FORMAT, shop: ctx.mode === "production" ? await boundShop(ctx.db) : null };
}

export async function loadTrackingSource(ctx: StateContext): Promise<TrackingSourceReport | null> {
  return (await readAppState<TrackingSourceReport>(ctx.db, await slotOf(ctx)))?.data ?? null;
}

const restored = new WeakSet<CarrierAdapter>();

/** Один раз на екземпляр адаптера (тобто на запуск сервера). */
export async function restoreTrackingSource(ctx: StateContext, carrier: CarrierAdapter): Promise<void> {
  if (!carrier.trackingMethods || restored.has(carrier)) return;
  restored.add(carrier);
  try {
    const saved = await loadTrackingSource(ctx);
    if (saved) carrier.trackingMethods.restore(saved);
  } catch (e) {
    logger.warn("tracking.source_not_restored", { error: e });
  }
}

export async function saveTrackingSource(ctx: ServiceContext, carrier: CarrierAdapter, last: { requested: number; found: number; origin: "poll" | "check" }): Promise<void> {
  if (!carrier.trackingMethods) return;
  try {
    const now = ctx.now();
    const state = carrier.trackingMethods.state();
    // Лише назви методів, HTTP-статуси й кількості: за цим рядком видно, звідки надходять статуси й чому не з кращого методу.
    logger.info("tracking.source", {
      carrier: carrier.code,
      origin: last.origin,
      found: `${last.found}/${last.requested}`,
      methods: state.working.map((w) => `${w.format}:${w.source}${w.movement ? "" : ":document"}`).join(",") || "none",
      attempts: state.attempts.map((a) => `${a.source}:${a.status ?? "net"}:${a.reason ?? "ok"}:${a.found}/${a.requested}`).join(","),
    });
    const report: TrackingSourceReport = { ...state, last: { ...last, at: now.toISOString() } };
    await writeAppState(ctx.db, await slotOf(ctx), report, { now, actorId: ctx.actor.id });
  } catch (e) {
    logger.warn("tracking.source_not_saved", { error: e });
  }
}


/** Час на перевірку: перший виклик може обійти кілька методів. */
const CHECK_TIMEOUT_MS = 60_000;

/**
 * Перевірка відстеження на справжніх номерах кабінету (лише GET) ТИМ САМИМ адаптером, що й робоче опитування: знайдений
 * метод одразу діє для опитування й зберігається. Потрібна, бо власних накладних у застосунку ще немає — опитуванню нічого
 * питати, а «працює / не працює» треба знати до першої накладної. Збій перевізника — CarrierError.
 */
export async function checkTracking(ctx: ServiceContext, carrier: CarrierAdapter, numbers: string[]): Promise<{ snapshots: TrackingSnapshot[]; methods: TrackingMethodState | null }> {
  if (!carrier.getTracking || numbers.length === 0) return { snapshots: [], methods: carrier.trackingMethods?.state() ?? null };
  await restoreTrackingSource(ctx, carrier);
  const snapshots = await carrier.getTracking(numbers, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
  await saveTrackingSource(ctx, carrier, { requested: numbers.length, found: snapshots.length, origin: "check" });
  return { snapshots, methods: carrier.trackingMethods?.state() ?? null };
}
