/**
 * Відповіді власника від 30.12.2026–01.01.2027, які застосунок записує сам — кожну один раз (позначка в пам'яті правила). Змінене чи
 * очищене після цього не повертається; кожна зміна — через наявний сервіс, з історією й аудитом.
 *
 * 1. «Ми самостійно виробляємо нашу продукцію» → customs.manufacturerConfirmed.
 * 2. HS-коди (остаточне рішення 31.12.2026): США — 9503009900, решта — 8714999000. Замінюються лише попередні коди (навпаки); інші, вписані
 *    людиною, лишаються. Ті самі два коди, вписані в окремий варіант, прибираються — інакше вони перебивали б правило.
 * 3. Mystery Box Basic / Plus / Premium: коробки, правила пакування й дані товарів (products/mystery-box.ts).
 *
 * 4. Адреса реєстрації покупця (DE, SK, HU, FR) — адреса доставки, як у попередньому застосунку власника (рішення 01.01.2027).
 */
import { createMaterial } from "~/modules/packaging/materials.server";
import { boxOfSize } from "~/modules/packaging/box-selection";
import { loadBoxCandidates } from "~/modules/packaging/parcel.server";
import { MYSTERY_TIERS, MYSTERY_BOXES } from "~/modules/products/mystery-box";
import { applyMysteryBoxData } from "~/modules/products/mystery-box.server";
import { hsRuleFingerprint } from "~/modules/products/hs-rule";
import { clearRuleCodesFromVariants, revalidateHsOrders } from "~/modules/products/hs-rule-settings.server";
import { MYSTERY_RULE_KEY } from "~/modules/packaging/box-rules";
import { DEFAULT_WHEELIE_BAR_HS } from "~/modules/settings/schema";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { saveWarehouseSettings } from "~/modules/warehouse/settings.server";
import type { AutoRule } from "./engine.server";

/** Коди, які діяли до 31.12.2026 і які власник виправив. */
const REVERSED_HS = "US:8714999000|*:9503009900";
const TIER_NAME = { basic: "Basic", plus: "Plus", premium: "Premium" } as const;

export const ownerAnswersRule: AutoRule = async ({ svc, memory }) => {
  let filled = 0;

  const { values, versions } = await loadSettings(svc.db);
  const customs = { ...values.customs };
  if (!memory.has("manufacturer") && !customs.manufacturerConfirmed) {
    customs.manufacturerConfirmed = true;
    filled += 1;
  }
  if (!memory.has("registration") && !(customs.recipientRegistrationAddress === "shipping" && customs.recipientRegistrationAddressConfirmed)) {
    customs.recipientRegistrationAddress = "shipping";
    customs.recipientRegistrationAddressConfirmed = true;
    filled += 1;
  }
  const swapHs = !memory.has("hs-final") && hsRuleFingerprint(customs.wheelieBarHs) === REVERSED_HS;
  if (swapHs) {
    customs.wheelieBarHs = DEFAULT_WHEELIE_BAR_HS;
    filled += 1;
  }
  if (filled > 0) {
    const saved = await updateSetting(svc.db, svc.actor, "customs", customs, versions.customs);
    if (!saved.ok) return { state: "failed" };
    if (swapHs) await revalidateHsOrders(svc, [values.customs.wheelieBarHs, customs.wheelieBarHs]);
  }
  memory.add("manufacturer", "registration", "hs-final");
  let cleared = 0;
  if (!memory.has("hsVariants-final")) {
    // Лише за кодами, які назвав власник: інші коди в налаштуваннях — уже чиєсь пізніше рішення.
    if (hsRuleFingerprint(customs.wheelieBarHs) === hsRuleFingerprint(DEFAULT_WHEELIE_BAR_HS)) cleared = await clearRuleCodesFromVariants(svc, customs.wheelieBarHs);
    memory.add("hsVariants-final");
  }

  const boxRules = { ...values.warehouse.boxRules };
  const newRules: string[] = [];
  for (const tier of MYSTERY_TIERS) {
    const key = MYSTERY_RULE_KEY[tier];
    if (memory.has(key)) continue;
    newRules.push(key);
    if (boxRules[key]) continue;
    const size = MYSTERY_BOXES[tier].sizeMm;
    const code = `box-mystery-${tier}`;
    const all = await loadBoxCandidates(svc.db, { includeInactive: true });
    let box = boxOfSize(all.filter((b) => b.active), size);
    // Вимкнену чи змінену людиною коробку не дублюємо.
    if (!box && !boxOfSize(all, size) && !all.some((b) => b.code === code)) {
      const [innerLengthMm, innerWidthMm, innerHeightMm] = size;
      await createMaterial(svc, { code, name: `Mystery Box ${TIER_NAME[tier]} ${size.map((mm) => mm / 10).join("×")}`, kind: "box", innerLengthMm, innerWidthMm, innerHeightMm });
      box = boxOfSize(await loadBoxCandidates(svc.db), size);
    }
    if (!box) continue;
    boxRules[key] = box.code;
    filled += 1;
  }
  if (newRules.some((k) => boxRules[k as keyof typeof boxRules] !== values.warehouse.boxRules[k as keyof typeof boxRules])) {
    const { result } = await saveWarehouseSettings(svc, { boxRules }, versions.warehouse);
    if (!result.ok) return { state: "failed" };
  }
  memory.add(...newRules);

  const variants = cleared + (await applyMysteryBoxData(svc)).filled;
  return filled + variants > 0 ? { state: "applied", params: { filled, variants } } : { state: "done" };
};
