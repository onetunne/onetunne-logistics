/**
 * «Лише справжні дані» (app/modules/shipments/real-data.ts) для тестів зі СПРАВЖНІМ перевізником (mode = "live"):
 * коробка з габаритами й вагою тари, вибрана вручну тим самим сервісом, що й екран пакування (saveOrderParcel, з
 * історією), і підтвердження власника «товари виробляємо самі» (номер виробника для митниці ЄС). Демо-замовлення
 * без габаритів товарів інакше отримали б шаблонну упаковку — і накладна для справжнього перевізника не створилася б.
 * І щойно прочитаний кабінет Nova Post без чужих накладних: без нього справжня накладна не створюється
 * (duplicate_check_unavailable, shipments/external-waybills.server.ts), а мережі в тестах немає.
 */
import { eq } from "drizzle-orm";
import { orders, packagingMaterials } from "~/db/schema";
import { saveCabinetState, type CabinetMatch, type CabinetState } from "~/modules/carrier-review/cabinet-state.server";
import { saveOrderParcel } from "~/modules/packing/packing.server";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { OWNER, type TestEnv } from "../helpers";

/** Підтвердження «товари виробляємо самі» (налаштування «Митні документи»). Ідемпотентне. */
export async function confirmManufacturer(env: Pick<TestEnv, "handle">): Promise<void> {
  const db = env.handle.db;
  const { values, versions } = await loadSettings(db);
  if (values.customs.manufacturerConfirmed) return;
  const r = await updateSetting(db, OWNER, "customs", { ...values.customs, manufacturerConfirmed: true }, versions.customs);
  if (!r.ok) throw new Error("customs settings were not saved");
}

/** Кабінет Nova Post «щойно прочитано»: типово — весь список, чужих накладних немає. Інші дані — лише в тесті захисту. */
export async function readCabinet(
  ctx: Parameters<typeof saveCabinetState>[0],
  { matches = [], ...state }: Partial<Omit<CabinetState, "matches">> & { matches?: Omit<CabinetMatch, "seenAt">[] } = {},
): Promise<void> {
  const readAt = state.readAt ?? ctx.now().toISOString();
  await saveCabinetState(ctx, { complete: true, coveredSince: null, deleted: [], ...state, readAt, matches: matches.map((m) => ({ ...m, seenAt: readAt })) });
}

/** Вибрана вручну демо-коробка (типово box_m: внутрішні габарити й вага тари задані) + confirmManufacturer + readCabinet. */
export async function giveRealWaybillData(env: TestEnv, orderId: string, opts: { box?: string } = {}): Promise<void> {
  const db = env.handle.db;
  const [box] = await db.select({ id: packagingMaterials.id }).from(packagingMaterials).where(eq(packagingMaterials.code, opts.box ?? "box_m"));
  if (!box) throw new Error(`demo box ${opts.box ?? "box_m"} not found`);
  const [order] = await db.select({ version: orders.version, boxId: orders.parcelBoxMaterialId }).from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error("order not found");
  if (order.boxId !== box.id) await saveOrderParcel(env.ctx(OWNER), orderId, { expectedVersion: order.version, boxMaterialId: box.id });
  await confirmManufacturer(env);
  await readCabinet(env.ctx(OWNER));
}
