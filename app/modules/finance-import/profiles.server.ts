/**
 * Етап 6, WP5: профілі колонок власника (docs/stage6-design.md §7.3 крок 2, §17.5 `carrier_import_profiles`):
 * версіоновані (нова версія — попередня неактивна), застосовуються автоматично за підписом заголовка (SHA-256
 * нормалізованих клітинок), кожна зміна — в історії змін (`import_profile`). Вбудованого профілю «Нова пошта» немає:
 * формат файлів перевізника не документований і не перевірявся на реальних зразках (D-9).
 */
import { createHash } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { carrierImportProfiles } from "~/db/schema";
import { ConflictError, DomainError } from "~/lib/errors";
import { requireFinance } from "~/modules/finance/core/access.server";
import { writeFinanceChange } from "~/modules/finance/core/change-log.server";
import { lockFinanceOperation } from "~/modules/finance/core/locks.server";
import { DEFAULT_STORE_ID } from "~/modules/finance/core/store.server";
import type { ServiceContext } from "~/server/types";
import { carrierImportProfileSchema, headerSignatureSource, type CarrierImportProfile } from "./profile";

export function headerSignature(cells: readonly string[]): string {
  return createHash("sha256").update(headerSignatureSource(cells), "utf8").digest("hex");
}

export interface ImportProfileRow {
  id: string;
  carrierCode: string;
  name: string;
  headerSignature: string;
  sheet: string | null;
  headerRow: number;
  version: number;
  config: CarrierImportProfile;
  updatedAt: Date;
}

function toRow(r: typeof carrierImportProfiles.$inferSelect): ImportProfileRow | null {
  const parsed = carrierImportProfileSchema.safeParse(r.config);
  if (!parsed.success) return null;
  return { id: r.id, carrierCode: r.carrierCode, name: r.name, headerSignature: r.headerSignature, sheet: r.sheet, headerRow: r.headerRow, version: r.version, config: parsed.data, updatedAt: r.updatedAt };
}

/** Діючий профіль за підписом заголовка (без грошей; для підказки кроку 2). */
export async function findProfileBySignature(db: DbOrTx, carrierCode: string, signature: string): Promise<ImportProfileRow | null> {
  const [row] = await db
    .select()
    .from(carrierImportProfiles)
    .where(and(eq(carrierImportProfiles.storeId, DEFAULT_STORE_ID), eq(carrierImportProfiles.carrierCode, carrierCode), eq(carrierImportProfiles.headerSignature, signature), eq(carrierImportProfiles.active, true)));
  return row ? toRow(row) : null;
}

/** Діючі профілі перевізника (finance.view). */
export async function listImportProfiles(ctx: Pick<ServiceContext, "db" | "actor">, carrierCode?: string): Promise<ImportProfileRow[]> {
  requireFinance(ctx, "view");
  const conds = [eq(carrierImportProfiles.storeId, DEFAULT_STORE_ID), eq(carrierImportProfiles.active, true)];
  if (carrierCode) conds.push(eq(carrierImportProfiles.carrierCode, carrierCode));
  const rows = await ctx.db.select().from(carrierImportProfiles).where(and(...conds)).orderBy(desc(carrierImportProfiles.updatedAt)).limit(100);
  return rows.map(toRow).filter((r): r is ImportProfileRow => r !== null);
}

export interface SaveProfileInput {
  carrierCode: string;
  name: string;
  /** Нормалізовані клітинки заголовка (підпис рахує сервер). */
  headerCells: readonly string[];
  sheet: string | null;
  headerRow: number;
  config: unknown;
}

/** Зберігає профіль: новий (версія 1) або нова версія профілю того самого підпису (finance.manage). */
export async function saveImportProfile(ctx: Pick<ServiceContext, "db" | "actor">, input: SaveProfileInput): Promise<{ id: string; version: number }> {
  requireFinance(ctx, "manage");
  const name = input.name.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!name) throw new DomainError("financeShipping.error.profileNameRequired", 400);
  const config = carrierImportProfileSchema.parse(input.config);
  if (!Number.isInteger(input.headerRow) || input.headerRow < 1 || input.headerRow > 30) throw new DomainError("financeShipping.error.headerRowInvalid", 400);
  const signature = headerSignature(input.headerCells);
  return ctx.db.transaction(async (tx) => {
    await lockFinanceOperation(tx, `import-profile|${input.carrierCode}|${signature}`);
    const [current] = await tx
      .select()
      .from(carrierImportProfiles)
      .where(and(eq(carrierImportProfiles.storeId, DEFAULT_STORE_ID), eq(carrierImportProfiles.carrierCode, input.carrierCode), eq(carrierImportProfiles.headerSignature, signature), eq(carrierImportProfiles.active, true)));
    if (current) {
      const updated = await tx.update(carrierImportProfiles).set({ active: false, updatedAt: new Date() }).where(and(eq(carrierImportProfiles.id, current.id), eq(carrierImportProfiles.active, true))).returning({ id: carrierImportProfiles.id });
      if (updated.length === 0) throw new ConflictError();
    }
    const version = (current?.version ?? 0) + 1;
    const [row] = await tx
      .insert(carrierImportProfiles)
      .values({ storeId: DEFAULT_STORE_ID, carrierCode: input.carrierCode, name, headerSignature: signature, sheet: input.sheet?.slice(0, 100) ?? null, headerRow: input.headerRow, config: config as unknown as Record<string, unknown>, version, active: true, builtin: false, createdBy: ctx.actor.id })
      .returning({ id: carrierImportProfiles.id });
    await writeFinanceChange(tx, ctx.actor, {
      entityType: "import_profile",
      entityId: row!.id,
      action: current ? "update" : "create",
      before: current ? { carrierCode: current.carrierCode, version: current.version, active: false, headerSignature: signature } : null,
      after: { carrierCode: input.carrierCode, version, active: true, headerSignature: signature, ...(config.documentKind ? { documentKind: config.documentKind } : {}) },
    });
    return { id: row!.id, version };
  });
}
