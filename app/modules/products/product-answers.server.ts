/**
 * «Одна відповідь на товар»: читання питань і запис відповіді власника (правила й підказки — product-answers.ts).
 *
 * - НІЧОГО не записується без явного надсилання форми; наявне значення (з Shopify чи з застосунку) не замінюється — для цього
 *   є сторінка «Товари»;
 * - відповідь стосується лише товарів, які власник бачив у групі (products), і не більшої кількості порожніх полів, ніж було
 *   на сторінці (expected): новий варіант чи товар між показом і натисканням → «перелік змінився», нічого не записано;
 * - значення — перевизначення застосунку (Shopify не змінюється), інші перевизначення варіанта зберігаються; журнал —
 *   `product.customs_updated`, via = owner_answer, лише назви полів;
 * - після коміту перевіряються замовлення, які ВЖЕ перевіряли; сам матеріал не є входом перевірки (validation/products.ts).
 */
import { asc, inArray } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { products, productVariants } from "~/db/schema";
import { ForbiddenError, requirePermission } from "~/domain/permissions";
import type { SavedWaybillReview } from "~/modules/carrier-review/review-state.server";
import { COUNTRY_CODES } from "~/modules/messenger/interpreter/countries";
import { revalidateOrdersAfterVariantEdit, writeVariantOverridesInTx } from "~/modules/orders/workflow.server";
import { formString } from "~/server/http.server";
import type { ServiceContext } from "~/server/types";
import { customsOverridesInputSchema, readOverrides, type CustomsOverrides } from "./customs-overrides";
import {
  buildProductAnswerGroups,
  decodeExpected,
  HS_CODE_OTHER,
  hsCodeAnswer,
  isEnglishText,
  lacksAnswer,
  NOVA_POST_HS_CODE,
  PRODUCT_ANSWER_FIELDS,
  WHEELIE_BAR_GROUP,
  wheelieBarProductIds,
  type AnswerVariant,
  type ProductAnswerField,
  type ProductAnswerGroup,
  type ProductAnswerResult,
} from "./product-answers";
import { WHEELIE_BAR_MIN_GRAMS } from "./wheelie-bar";
import { classifyCatalog } from "./wheelie-bar-material.server";

export type { ProductAnswerGroup, ProductAnswerResult } from "./product-answers";

/** Чинні варіанти активних товарів (за назвою) з ефективними значеннями й сирими перевизначеннями. */
async function loadAnswerVariants(db: DbOrTx): Promise<(AnswerVariant & { customsOverrides: unknown })[]> {
  return (await classifyCatalog(db))
    .filter((v) => v.live)
    .map((v) => ({
      id: v.id,
      productId: v.productId,
      productTitle: v.productTitle,
      variantTitle: v.variantTitle,
      verdict: v.verdict,
      materialFilledBefore: v.filledBefore,
      values: v.effective,
      customsOverrides: v.effective.customsOverrides,
    }))
    .sort(
      (a, b) =>
        a.productTitle.localeCompare(b.productTitle, "uk") || a.variantTitle.localeCompare(b.variantTitle, "uk", { numeric: true }) || (a.id < b.id ? -1 : 1),
    );
}

/** Групи товарів, яким чогось бракує, з підказками збереженої звірки накладних (лише для сторінки власника; лише читання). */
export async function loadProductAnswerGroups(ctx: Pick<ServiceContext, "db" | "mode">, saved: SavedWaybillReview | null): Promise<ProductAnswerGroup[]> {
  return buildProductAnswerGroups(await loadAnswerVariants(ctx.db), saved?.last?.review.products ?? null);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Answers = Pick<CustomsOverrides, ProductAnswerField>;

/** Поля форми → перевірені значення (порожнє — без відповіді) або перше поле з помилкою. */
function parseAnswers(form: FormData, key: string | null): { answers: Answers } | { invalid: ProductAnswerField } {
  const choice = formString(form, "hsCode").trim();
  const hsCode = hsCodeAnswer(choice, formString(form, "hsCodeOther"));
  // Вибрано «Інший код», але код не вписано — власник мав на увазі відповідь, тож не мовчимо.
  if (choice === HS_CODE_OTHER && hsCode === "") return { invalid: "hsCode" };
  const raw: Record<ProductAnswerField, string> = {
    hsCode,
    customsDescription: formString(form, "customsDescription"),
    material: formString(form, "material"),
    countryOfOrigin: formString(form, "countryOfOrigin"),
    weightGrams: formString(form, "weightGrams").replace(/\s/g, ""),
  };
  const answers: Answers = {};
  for (const field of PRODUCT_ANSWER_FIELDS) {
    const parsed = customsOverridesInputSchema.pick({ [field]: true } as { [K in ProductAnswerField]: true }).safeParse({ [field]: raw[field] });
    if (!parsed.success) return { invalid: field };
    if (parsed.data[field] !== undefined) Object.assign(answers, { [field]: parsed.data[field] });
  }
  // Відповідь іде в накладні всіх варіантів одразу, тож перевіряється суворіше за форму одного варіанта.
  if (answers.hsCode && !NOVA_POST_HS_CODE.test(answers.hsCode)) return { invalid: "hsCode" };
  if (answers.customsDescription && !isEnglishText(answers.customsDescription)) return { invalid: "customsDescription" };
  if (answers.material && !isEnglishText(answers.material)) return { invalid: "material" };
  if (answers.countryOfOrigin && !COUNTRY_CODES.has(answers.countryOfOrigin)) return { invalid: "countryOfOrigin" };
  // «2» замість «2000» (кілограми замість грамів) розійшлося б на десятки варіантів; легше за межу — не сталевий WHEELIE BAR.
  if (key === WHEELIE_BAR_GROUP && answers.weightGrams !== undefined && answers.weightGrams < WHEELIE_BAR_MIN_GRAMS) return { invalid: "weightGrams" };
  return { answers };
}

/**
 * Записує відповідь власника в порожні поля варіантів групи. Лише людина з роллю owner і orders.edit: фонове завдання
 * (SYSTEM_ACTOR теж має роль owner) відповідати за власника не може.
 */
export async function saveProductAnswers(ctx: ServiceContext, form: FormData): Promise<ProductAnswerResult> {
  requirePermission(ctx.actor, "orders.edit");
  if (ctx.actor.kind !== "user" || ctx.actor.role !== "owner") throw new ForbiddenError("orders.edit");

  const group = formString(form, "group").trim().toLowerCase();
  const key = group === WHEELIE_BAR_GROUP || UUID.test(group) ? group : null;
  const parsed = parseAnswers(form, key);
  if ("invalid" in parsed) return { ok: false, key, reason: "invalid", field: parsed.invalid };
  const { answers } = parsed;
  const fields = PRODUCT_ANSWER_FIELDS.filter((f) => answers[f] !== undefined);
  if (fields.length === 0) return { ok: false, key, reason: "nothing_entered" };

  const seen = formString(form, "products")
    .toLowerCase()
    .split(",")
    .map((id) => id.trim())
    .filter((id) => UUID.test(id) && (key === WHEELIE_BAR_GROUP || id === key));
  if (key === null || seen.length === 0) return { ok: false, key, reason: "changed" };
  const productIds = new Set(seen);
  const expectedRaw = formString(form, "expected");
  const expected = expectedRaw === "" ? null : decodeExpected(expectedRaw);

  const outcome = await ctx.db.transaction(async (tx) => {
    // Той самий порядок блокувань, що й у синхронізації товарів і правила «Steel»: рядки товарів, потім варіанти за id.
    await tx.select({ id: products.id }).from(products).where(inArray(products.id, [...productIds])).orderBy(asc(products.id)).for("no key update");
    await tx
      .select({ id: productVariants.id })
      .from(productVariants)
      .where(inArray(productVariants.productId, [...productIds]))
      .orderBy(asc(productVariants.id))
      .for("no key update");
    // Каталог читається знову вже під блокуванням: назва, статус і значення могли змінитися після показу сторінки.
    const catalog = await loadAnswerVariants(tx);
    const bars = wheelieBarProductIds(catalog);
    const target = catalog.filter((v) => productIds.has(v.productId) && bars.has(v.productId) === (key === WHEELIE_BAR_GROUP));
    const lacking = (f: ProductAnswerField) => target.filter((v) => lacksAnswer(v, f)).length;
    if (target.length === 0 || (expected && fields.some((f) => lacking(f) > (expected[f] ?? 0)))) return null;

    const filled: Partial<Record<ProductAnswerField, number>> = {};
    const orderIds = new Set<string>();
    for (const v of target) {
      const empty = fields.filter((f) => lacksAnswer(v, f));
      if (empty.length === 0) continue;
      const clean: CustomsOverrides = { ...readOverrides(v.customsOverrides), ...Object.fromEntries(empty.map((f) => [f, answers[f]])) };
      const affected = await writeVariantOverridesInTx(tx, ctx, v.id, clean, { fields: empty, via: "owner_answer" });
      if (empty.some((f) => f !== "material")) for (const id of affected) orderIds.add(id);
      for (const f of empty) filled[f] = (filled[f] ?? 0) + 1;
    }
    return { filled, orderIds: [...orderIds] };
  });
  if (!outcome) return { ok: false, key, reason: "changed" };
  if (Object.keys(outcome.filled).length === 0) return { ok: false, key, reason: "nothing_to_fill" };
  return { ok: true, key, filled: outcome.filled, revalidated: await revalidateOrdersAfterVariantEdit(ctx, outcome.orderIds) };
}
