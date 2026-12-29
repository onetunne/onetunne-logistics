/**
 * Імпорт / експорт налаштувань одним файлом (JSON) — лише власник.
 *
 * Навіщо: власник один раз завантажує свої дані (відправник, митниця, Nova Post, упаковка, склад, коробки, митні дані
 * й вага товарів — розділ `products`, transfer-products.server.ts), а потім може зберегти резервну копію. Дані НЕ потрапляють у код чи GitHub — лише в базу через звичайні
 * сервіси (`updateSetting` з історією версій і журналом, `createMaterial` / `updateMaterial`).
 *
 * Правила:
 * - лише роль owner + settings.manage (+ warehouse.adjust для коробок, orders.edit для товарів);
 * - файл ≤ SETTINGS_FILE_MAX_BYTES, формат `onetunne-logistics-settings` версії 1;
 * - кожен розділ — ЧАСТКОВИЙ: поля, яких немає у файлі, лишаються як були;
 * - усе перевіряється ДО запису; одна помилка — нічого не записано;
 * - фінанси, Telegram, Checkout і підтвердження тарифів через файл не змінюються;
 * - собівартість коробок файлом не передається й не експортується.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { PACKAGING_MATERIAL_KINDS, packagingMaterials, stockItems } from "~/db/schema";
import { ForbiddenError, requirePermission, type Actor } from "~/domain/permissions";
import { createMaterial, updateMaterial } from "~/modules/packaging/materials.server";
import {
  applyProductChanges,
  exportProductOverrides,
  loadLiveCatalog,
  parseProductEntries,
  planProductChanges,
  SETTINGS_FILE_MAX_PRODUCTS,
  type PlannedProductChange,
} from "./transfer-products.server";
import { materialInputSchema } from "~/modules/packaging/schemas";
import type { ServiceContext } from "~/server/types";
import { settingsSchemas, type AllSettings, type SettingsKey } from "./schema";
import { loadSettings, updateSetting } from "./settings.server";

export const SETTINGS_FILE_FORMAT = "onetunne-logistics-settings";
export const SETTINGS_FILE_VERSION = 1;
/** Ліміт розміру файлу налаштувань (байти): налаштування, коробки й до SETTINGS_FILE_MAX_PRODUCTS рядків товарів. */
export const SETTINGS_FILE_MAX_BYTES = 256 * 1024;
/** Найбільша кількість коробок / матеріалів в одному файлі. */
export const SETTINGS_FILE_MAX_MATERIALS = 100;

/** Розділи, які можна перенести файлом. Фінанси, Telegram, Checkout, автоматизація — ні. */
export const TRANSFER_KEYS = ["shipper", "customs", "novaPost", "packaging", "warehouse", "tracking"] as const satisfies readonly SettingsKey[];
export type TransferKey = (typeof TRANSFER_KEYS)[number];

/** Поля, які файл не змінює (підтвердження власника робиться лише кнопкою на сторінці). */
const PROTECTED_FIELDS: Partial<Record<TransferKey, readonly string[]>> = {
  novaPost: ["tariffConfirmation"],
  customs: ["recipientRegistrationAddressConfirmed", "manufacturerConfirmed", "wheelieBarHs"],
  warehouse: ["shopifyPush", "externalShopifyChanges"],
};

const partial = z.record(z.string(), z.unknown());

const fileSchema = z.object({
  format: z.literal(SETTINGS_FILE_FORMAT),
  version: z.literal(SETTINGS_FILE_VERSION),
  exportedAt: z.string().optional(),
  note: z.string().max(500).optional(),
  settings: z
    .object(Object.fromEntries(TRANSFER_KEYS.map((k) => [k, partial.optional()])) as Record<TransferKey, z.ZodOptional<typeof partial>>)
    .strict()
    .default({}),
  materials: z.array(partial).max(SETTINGS_FILE_MAX_MATERIALS).default([]),
  products: z.array(partial).max(SETTINGS_FILE_MAX_PRODUCTS).default([]),
});

export interface TransferIssue {
  /** Розділ або «materials[2]». */
  where: string;
  /** Поле (шлях через крапку) або "" для всього розділу. */
  field: string;
  /** Код повідомлення (ключ i18n `settings.transfer.issue.*` або повідомлення zod). */
  code: string;
}

export type TransferImportResult =
  | {
      ok: true;
      /** Розділи, які змінено (нова версія з історією). */
      changed: TransferKey[];
      /** Розділи з файлу, що вже мали ті самі значення. */
      unchanged: TransferKey[];
      materialsCreated: string[];
      materialsUpdated: string[];
      materialsUnchanged: string[];
      /** Варіанти товарів зі зміненими митними даними / вагою / габаритами (розділ products). */
      productsUpdated: number;
      /** Варіанти товарів з файлу, що вже мали ті самі значення. */
      productsUnchanged: number;
      /** Замовлення з цими товарами, перевірені повторно після зміни. */
      ordersRevalidated: number;
      /** Поля, які файл намагався змінити, але вони змінюються лише кнопкою на сторінці (проігноровано). */
      ignoredFields: string[];
    }
  | { ok: false; issues: TransferIssue[] };

function assertOwner(actor: Actor): void {
  requirePermission(actor, "settings.manage");
  if (actor.role !== "owner") throw new ForbiddenError("settings.manage");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Розбір тексту файлу. Помилка формату — один пункт без запису. */
export function parseSettingsFile(text: string): { ok: true; file: z.infer<typeof fileSchema> } | { ok: false; issues: TransferIssue[] } {
  if (new TextEncoder().encode(text).byteLength > SETTINGS_FILE_MAX_BYTES) {
    return { ok: false, issues: [{ where: "file", field: "", code: "settings.transfer.issue.tooLarge" }] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return { ok: false, issues: [{ where: "file", field: "", code: "settings.transfer.issue.notJson" }] };
  }
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.slice(0, 20).map((i) => ({
        where: "file",
        field: i.path.join("."),
        code: i.path[0] === "format" || i.path[0] === "version" ? "settings.transfer.issue.wrongFormat" : "settings.transfer.issue.invalid",
      })),
    };
  }
  return { ok: true, file: parsed.data };
}

interface PlannedSetting {
  key: TransferKey;
  value: unknown;
  version: number;
  same: boolean;
}

interface PlannedMaterial {
  code: string;
  input: z.input<typeof materialInputSchema>;
  existing: { id: string; same: boolean } | null;
}

/**
 * Імпорт файлу налаштувань. Спершу перевіряє все (розділи — схемами налаштувань, коробки — схемою матеріалів),
 * лише потім пише. Повторний імпорт того самого файлу нічого не змінює (ідемпотентно).
 */
export async function importSettingsFile(ctx: ServiceContext, text: string): Promise<TransferImportResult> {
  assertOwner(ctx.actor);
  const parsedFile = parseSettingsFile(text);
  if (!parsedFile.ok) return parsedFile;
  const { file } = parsedFile;
  if (file.materials.length > 0) requirePermission(ctx.actor, "warehouse.adjust");
  if (file.products.length > 0) requirePermission(ctx.actor, "orders.edit");

  const issues: TransferIssue[] = [];
  const ignoredFields: string[] = [];
  const { values, versions } = await loadSettings(ctx.db);

  const planned: PlannedSetting[] = [];
  for (const key of TRANSFER_KEYS) {
    const patch = file.settings[key];
    if (!patch) continue;
    const protectedFields = PROTECTED_FIELDS[key] ?? [];
    const clean: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(patch)) {
      if (protectedFields.includes(field)) {
        ignoredFields.push(`${key}.${field}`);
        continue;
      }
      clean[field] = value;
    }
    const stored = values[key] as Record<string, unknown>;
    const merged = { ...stored, ...clean };
    const result = (settingsSchemas[key] as z.ZodTypeAny).safeParse(merged);
    if (!result.success) {
      for (const i of result.error.issues) issues.push({ where: key, field: i.path.join("."), code: i.message });
      continue;
    }
    planned.push({ key, value: result.data, version: versions[key], same: stableJson(result.data) === stableJson(stored) });
  }

  const plannedMaterials: PlannedMaterial[] = [];
  const seenCodes = new Set<string>();
  for (const [index, raw] of file.materials.entries()) {
    // Собівартість файлом не передається (фінанси — окремо, лише власник на сторінці матеріалу).
    const { unitCost: _unitCost, costCurrency: _costCurrency, ...rest } = raw;
    const result = materialInputSchema.safeParse(rest);
    if (!result.success) {
      for (const i of result.error.issues) issues.push({ where: `materials[${index}]`, field: i.path.join("."), code: i.message });
      continue;
    }
    const m = result.data;
    if (seenCodes.has(m.code)) {
      issues.push({ where: `materials[${index}]`, field: "code", code: "settings.transfer.issue.duplicateCode" });
      continue;
    }
    seenCodes.add(m.code);
    const [row] = await ctx.db.select().from(packagingMaterials).where(eq(packagingMaterials.code, m.code));
    const input = {
      code: m.code,
      name: m.name,
      kind: m.kind,
      unit: m.unit,
      innerLengthMm: m.innerLengthMm,
      innerWidthMm: m.innerWidthMm,
      innerHeightMm: m.innerHeightMm,
      maxWeightGrams: m.maxWeightGrams,
      tareWeightGrams: m.tareWeightGrams,
      active: m.active,
      lowStockThreshold: m.lowStockThreshold,
    };
    let existing: PlannedMaterial["existing"] = null;
    if (row) {
      // Поріг «мало на складі», якого немає у файлі, лишається як був (не скидається).
      if (!("lowStockThreshold" in rest)) {
        const [item] = await ctx.db.select({ t: stockItems.lowStockThreshold }).from(stockItems).where(eq(stockItems.materialId, row.id));
        input.lowStockThreshold = item?.t ?? null;
      }
      const same =
        row.name === m.name &&
        row.kind === m.kind &&
        row.unit === m.unit &&
        row.active === m.active &&
        row.innerLengthMm === m.innerLengthMm &&
        row.innerWidthMm === m.innerWidthMm &&
        row.innerHeightMm === m.innerHeightMm &&
        row.maxWeightGrams === m.maxWeightGrams &&
        row.tareWeightGrams === m.tareWeightGrams &&
        !("lowStockThreshold" in rest);
      existing = { id: row.id, same };
    }
    plannedMaterials.push({ code: m.code, input, existing });
  }

  // Товари: розбір і пошук у каталозі застосунку — теж ДО будь-якого запису.
  let plannedProducts: PlannedProductChange[] = [];
  if (file.products.length > 0) {
    const entries = parseProductEntries(file.products, issues);
    if (entries.length > 0) plannedProducts = planProductChanges(await loadLiveCatalog(ctx.db), entries, issues);
  }

  if (issues.length > 0) return { ok: false, issues: issues.slice(0, 30) };

  const changed: TransferKey[] = [];
  const unchanged: TransferKey[] = [];
  for (const p of planned) {
    if (p.same) {
      unchanged.push(p.key);
      continue;
    }
    const r = await updateSetting(ctx.db, ctx.actor, p.key, p.value, p.version);
    if (!r.ok) {
      return {
        ok: false,
        issues: Object.entries(r.fieldErrors).map(([field, code]) => ({ where: p.key, field, code })),
      };
    }
    changed.push(p.key);
  }

  const materialsCreated: string[] = [];
  const materialsUpdated: string[] = [];
  const materialsUnchanged: string[] = [];
  for (const m of plannedMaterials) {
    if (!m.existing) {
      await createMaterial(ctx, m.input);
      materialsCreated.push(m.code);
    } else if (m.existing.same) {
      materialsUnchanged.push(m.code);
    } else {
      await updateMaterial(ctx, m.existing.id, m.input);
      materialsUpdated.push(m.code);
    }
  }

  const productResult = await applyProductChanges(ctx, plannedProducts);

  return {
    ok: true,
    changed,
    unchanged,
    materialsCreated,
    materialsUpdated,
    materialsUnchanged,
    productsUpdated: productResult.updated,
    productsUnchanged: productResult.unchanged,
    ordersRevalidated: productResult.ordersRevalidated,
    ignoredFields,
  };
}

/** Експорт (резервна копія) — ті самі розділи, коробки й дані товарів, без собівартості та підтверджень. */
export async function exportSettingsFile(ctx: ServiceContext): Promise<string> {
  assertOwner(ctx.actor);
  const { values } = await loadSettings(ctx.db);
  const out: Partial<Record<TransferKey, unknown>> = {};
  for (const key of TRANSFER_KEYS) {
    const value = { ...(values as AllSettings)[key] } as Record<string, unknown>;
    for (const f of PROTECTED_FIELDS[key] ?? []) delete value[f];
    out[key] = value;
  }
  const rows = await ctx.db.select().from(packagingMaterials).orderBy(packagingMaterials.code);
  const materials = rows
    .filter((r) => (PACKAGING_MATERIAL_KINDS as readonly string[]).includes(r.kind))
    .map((r) => ({
      code: r.code,
      name: r.name,
      kind: r.kind,
      unit: r.unit,
      innerLengthMm: r.innerLengthMm,
      innerWidthMm: r.innerWidthMm,
      innerHeightMm: r.innerHeightMm,
      maxWeightGrams: r.maxWeightGrams,
      tareWeightGrams: r.tareWeightGrams,
      active: r.active,
    }));
  return `${JSON.stringify(
    {
      format: SETTINGS_FILE_FORMAT,
      version: SETTINGS_FILE_VERSION,
      exportedAt: ctx.now().toISOString(),
      settings: out,
      materials,
      products: await exportProductOverrides(ctx.db),
    },
    null,
    2,
  )}\n`;
}
