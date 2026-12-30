/**
 * Коробки для складу замовлення (packaging/box-rules.ts): порожні правила заповнюються коробками, у яких їздили накладні
 * власника, прийняті Nova Post (звірено 30.12.2026). Коробка впізнається за внутрішніми габаритами, бо назви й коди власник
 * міг змінити. Коробку для 2–3 WHEELIE BAR застосунок додає сам: її розмір — із тих самих накладних. Вагу порожньої коробки
 * й коробку Mystery Box ніде не вказано — вони не заповнюються.
 */
import { loadBoxCandidates, type BoxCandidate } from "~/modules/packaging/parcel.server";
import { boxInnerDims } from "~/modules/packaging/box-selection";
import { createMaterial } from "~/modules/packaging/materials.server";
import type { BoxRules } from "~/modules/settings/schema";
import { loadSettings } from "~/modules/settings/settings.server";
import { saveWarehouseSettings } from "~/modules/warehouse/settings.server";
import type { AutoRule } from "./engine.server";

const KNOWN_BOXES = { bar: [440, 140, 70], bars: [400, 240, 210], damper: [260, 120, 50] } as const;
const LARGE_BOX = { code: "box-large", name: "Коробка 40×24×21 (2–3 WHEELIE BAR)" };

const boxOfSize = (boxes: readonly BoxCandidate[], size: readonly number[]) =>
  [...boxes].sort((a, b) => (a.code < b.code ? -1 : 1)).find((b) => b.kind === "box" && boxInnerDims(b)?.join() === size.join());



export const boxRulesRule: AutoRule = async ({ svc, memory }) => {
  const { values, versions } = await loadSettings(svc.db);
  const current = values.warehouse.boxRules;
  let boxes = await loadBoxCandidates(svc.db);
  // Без основної коробки це не той набір коробок, який описують накладні: нічого не вгадуємо.
  if (!boxOfSize(boxes, KNOWN_BOXES.bar)) return { state: current.bar ? "done" : "waiting" };

  if (!current.bars && !memory.has("bars") && !boxOfSize(boxes, KNOWN_BOXES.bars)) {
    const all = await loadBoxCandidates(svc.db, { includeInactive: true });
    // Вимкнену власником коробку такого розміру не дублюємо.
    if (!boxOfSize(all, KNOWN_BOXES.bars) && !all.some((b) => b.code === LARGE_BOX.code)) {
      const [innerLengthMm, innerWidthMm, innerHeightMm] = KNOWN_BOXES.bars;
      await createMaterial(svc, { ...LARGE_BOX, kind: "box", innerLengthMm, innerWidthMm, innerHeightMm });
      boxes = await loadBoxCandidates(svc.db);
    }
  }

  const next: BoxRules = { ...current };
  let filled = 0;
  for (const key of ["bar", "bars", "damper"] as const) {
    if (current[key]) memory.add(key);
    // Правило, яке власник очистив, не повертається.
    if (current[key] || memory.has(key)) continue;
    const box = boxOfSize(boxes, KNOWN_BOXES[key]);
    if (!box) continue;
    next[key] = box.code;
    filled += 1;
  }
  if (filled === 0) return { state: current.bar ? "done" : "owner" };
  const { result } = await saveWarehouseSettings(svc, { boxRules: next }, versions.warehouse);
  if (!result.ok) return { state: "failed" };
  for (const key of ["bar", "bars", "damper"] as const) if (next[key]) memory.add(key);
  return { state: "applied", params: { filled } };
};
