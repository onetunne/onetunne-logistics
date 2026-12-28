/**
 * Збережений результат «Звірки з накладними Nova Post» (state.nova_post_review, app-state.server.ts).
 *
 * Навіщо: раніше результат жив лише у відповіді на кнопку — будь-яка інша дія на сторінці або оновлення його стирали, і
 * власник не бачив блоків «Захист від дублів» та «Відстеження», які стояли в самому кінці. Тепер останній успішний
 * результат зберігається на сервері (звірка також запускається сама — modules/autoconfig) і показується, доки не
 * з'явиться новіший; невдала спроба його не стирає, а показується окремо.
 *
 * Дані власника (назва, контактна особа) — лише в базі застосунку й лише на сторінці власника: у журнал, аудит, файл
 * налаштувань і сповіщення не потрапляють.
 */
import type { ServiceContext } from "~/server/types";
import { readAppState, writeAppState, type AppStateSlot } from "~/modules/settings/app-state.server";
import { boundShop } from "~/modules/shopify-sync/store-binding.server";
import { runNovaPostWaybillReview, type WaybillReviewDeps, type WaybillReviewOutcome } from "./nova-post-review.server";

/** Версія форми збереженого результату: зміна структури WaybillReviewOutcome → нова версія (старий запис не читається). */
export const REVIEW_STATE_FORMAT = 2;

export type WaybillReviewOk = Extract<WaybillReviewOutcome, { ok: true }>;

export interface SavedWaybillReview {
  /** Останній успішний результат. */
  last: WaybillReviewOk | null;
  /** Остання спроба була невдалою (після `last`); null — остання спроба успішна. */
  failure: { at: string; status: number | null; error: string } | null;
}

type StateContext = Pick<ServiceContext, "db" | "mode">;

async function slotOf(ctx: StateContext): Promise<AppStateSlot> {
  return { key: "state.nova_post_review", format: REVIEW_STATE_FORMAT, shop: ctx.mode === "production" ? await boundShop(ctx.db) : null };
}

/** Збережений результат (null — звірки для цього магазину ще не було). */
export async function loadSavedReview(ctx: StateContext): Promise<SavedWaybillReview | null> {
  return (await readAppState<SavedWaybillReview>(ctx.db, await slotOf(ctx)))?.data ?? null;
}

/** Звірка + збереження результату. «Не налаштовано» (немає ключа) не зберігається. */
export async function runAndSaveReview(ctx: ServiceContext, deps: WaybillReviewDeps = {}): Promise<WaybillReviewOutcome> {
  const outcome = await runNovaPostWaybillReview(ctx, deps);
  if (!outcome.ok && outcome.reason === "not_configured") return outcome;
  const slot = await slotOf(ctx);
  const now = ctx.now();
  const previous = (await readAppState<SavedWaybillReview>(ctx.db, slot))?.data ?? null;
  const next: SavedWaybillReview = outcome.ok
    ? { last: outcome, failure: null }
    : { last: previous?.last ?? null, failure: { at: now.toISOString(), status: outcome.status, error: outcome.error } };
  await writeAppState(ctx.db, slot, next, { now, actorId: ctx.actor.id });
  return outcome;
}
