/**
 * Правила, джерело яких — Nova Post (лише читання): накладні, які кабінет уже прийняв, і довідник «хто може платити мито».
 * У кабінеті нічого не змінюється; HS-коди, договір, вага, розміри й пакування не заповнюються (types.ts — НІКОЛИ).
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { auditLog } from "~/db/schema";
import { applyNovaPostReviewPlan, applyNovaPostSenderValues } from "~/modules/carrier-review/nova-post-review.server";
import { type REVIEW_AUTO_FILL_FIELDS, type ReviewPlanRow } from "~/modules/carrier-review/nova-post-review";
import { runAndSaveReview } from "~/modules/carrier-review/review-state.server";
import { refreshCustomsFees } from "~/modules/customs/customs-fees.server";
import { getSetting } from "~/modules/settings/settings.server";
import type { AutoRule } from "./engine.server";

/**
 * Що заповнюється БЕЗ кліку. Описи й матеріал у чужих накладних часто — назва товару чи значення «для всіх», а власник
 * просив перевіряти матеріали окремо: їх пропонує лише кнопка на сторінці звірки.
 */
const RULE_FILL_FIELDS = ["countryOfOrigin"] as const satisfies readonly (typeof REVIEW_AUTO_FILL_FIELDS)[number][];
type FillField = (typeof RULE_FILL_FIELDS)[number];
const fillToken = (variantGid: string, field: string) => `${variantGid}:${field}`;

/**
 * Поля товару, які вже колись записувалися в застосунку (журнал `product.customs_updated`, людиною чи правилом): якщо поле
 * зараз порожнє, його очистили свідомо — правило його не заповнює. Ключ — gid варіанта Shopify.
 */
async function fieldsOnceSet(db: DbOrTx, variantGids: readonly string[]): Promise<Set<string>> {
  if (variantGids.length === 0) return new Set();
  const rows = await db
    .select({ gid: sql<string>`v.shopify_variant_id`, fields: sql<unknown>`${auditLog.details}->'fields'` })
    .from(auditLog)
    .innerJoin(sql`product_variants v`, sql`v.id::text = ${auditLog.entityId}`)
    .where(
      and(
        eq(auditLog.entityType, "variant"),
        eq(auditLog.action, "product.customs_updated"),
        inArray(sql`v.shopify_variant_id`, [...variantGids]),
      ),
    );
  const set = new Set<string>();
  for (const r of rows) if (Array.isArray(r.fields)) for (const f of r.fields) set.add(fillToken(r.gid, String(f)));
  return set;
}

/**
 * Звірка з накладними кабінету: зберігає її результат для сторінки, заповнює ПОРОЖНІ поля товарів значеннями, з якими
 * Nova Post уже прийняла накладні, і один раз ставить юридичну назву відправника (доручення власника 28.12.2026:
 * «юридичні дані мають відповідати кабінету Nova Post»). Назва, яку власник після цього змінив, не повертається.
 */
export const novaPostCabinetRule: AutoRule = async ({ svc, memory }) => {
  const outcome = await runAndSaveReview(svc);
  if (!outcome.ok) return { state: "waiting", params: { reason: outcome.reason } };
  const { review } = outcome;

  // --- порожні поля товарів ---
  const onceSet = await fieldsOnceSet(svc.db, review.plan.map((r) => r.shopifyVariantId));
  const rows: ReviewPlanRow[] = [];
  const filled: string[] = [];
  for (const row of review.plan) {
    const out: ReviewPlanRow = { shopifyVariantId: row.shopifyVariantId, label: row.label };
    for (const field of RULE_FILL_FIELDS as readonly FillField[]) {
      const token = fillToken(row.shopifyVariantId, field);
      if (!row[field] || memory.has(token) || onceSet.has(token)) continue;
      out[field] = row[field];
      filled.push(token);
    }
    if (Object.keys(out).length > 2) rows.push(out);
  }
  let products = 0;
  if (rows.length > 0) {
    const applied = await applyNovaPostReviewPlan(svc, JSON.stringify(rows));
    if (!applied.ok) return { state: "failed" };
    if (applied.applied) {
      products = applied.rows;
      memory.add(...filled);
    }
  }

  // --- юридична назва відправника ---
  let sender = 0;
  const legal = review.legalSender;
  if (legal && (await getSetting(svc.db, "shipper")).companyName !== legal.name && !memory.has("legalSender")) {
    const applied = await applyNovaPostSenderValues(svc, { senderCompany: legal.name });
    if (!applied.ok) return { state: "failed" };
    sender = applied.changed.length;
  }
  // Назва вже збігається (щойно або раніше) — далі це рішення власника.
  if (legal) memory.add("legalSender");

  const params = { products, sender, waybills: review.shipments.considered };
  return products > 0 || sender > 0 ? { state: "applied", params } : { state: "done", params };
};

/** Для яких країн Nova Post дозволяє відправнику платити мито й до якої вартості (лише читання довідника). */
export const customsPayerRule: AutoRule = async ({ svc, memory }) => {
  const r = await refreshCustomsFees(svc);
  const params = { senderPays: r.senderPays.length, recipientPays: r.recipientPays.length, unknown: r.unknown.length };
  if (r.state !== "updated" && r.state !== "fresh") return { state: "waiting", params: { ...params, reason: r.state } };
  // «Заповнено» — лише коли перелік країн справді змінився: щоденне перечитування довідника не є новою зміною.
  const token = `lists:${[...r.senderPays].sort().join(",")}|${[...r.recipientPays].sort().join(",")}`;
  if (memory.has(token)) return { state: "done", params };
  memory.add(token);
  return { state: "applied", params };
};
