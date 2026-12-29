/** Читання правила «HS-код WHEELIE BAR за країною» з бази (зміна — hs-rule-settings.server.ts). */
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { productVariants, products } from "~/db/schema";
import type { CarrierAdapter } from "~/integrations/carriers/types";
import type { WheelieBarHs } from "~/modules/settings/schema";
import { getSetting } from "~/modules/settings/settings.server";
import { effectiveVariant } from "./customs-overrides";
import { hsBrokerCheckPending, hsRuleActive, hsRuleApplies } from "./hs-rule";

export const loadHsRule = async (db: DbOrTx): Promise<WheelieBarHs> => (await getSetting(db, "customs")).wheelieBarHs;

/** Варіанти, HS-код яких дає правило: для списку «бракує митних даних» і «Готовності до запуску». */
export async function hsRuleVariantIds(db: DbOrTx, rule: WheelieBarHs): Promise<string[]> {
  // Без коду «для решти» частина країн лишилася б без коду — такий товар і далі вважається незаповненим.
  if (!hsRuleActive(rule) || rule.defaultCode === "") return [];
  const rows = await db
    .select({ variant: productVariants, title: products.title, handle: products.handle })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(or(isNull(productVariants.customsOverrides), and(isNotNull(productVariants.customsOverrides), sql`(${productVariants.customsOverrides} ->> 'hsCode') is null`)));
  return rows.filter((r) => hsRuleApplies(effectiveVariant(r.variant), r)).map((r) => r.variant.id);
}

/**
 * Автоматичне створення СПРАВЖНІХ накладних чекає, доки власник не позначить, що митний брокер звірив коди (рішення власника
 * 29.12.2026). Накладну, яку створює людина, це не зупиняє. Тестовий перевізник (демо) — без обмеження.
 */
export async function autoWaybillsWaitForBroker(db: DbOrTx, carrier: Pick<CarrierAdapter, "mode"> | null | undefined): Promise<boolean> {
  return carrier?.mode === "live" && hsBrokerCheckPending(await loadHsRule(db));
}
