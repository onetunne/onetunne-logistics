/**
 * Дані для вкладок «Налаштувань»: коробки складу (огляд) та «Історія дій» (журнал audit_log без персональних даних).
 */
import { listBoxMemory } from "~/modules/packaging/box-memory.server";
import { and, desc, eq, inArray, like, or, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { auditLog, packagingMaterials, staffMembers } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { BOX_KINDS } from "~/modules/packaging/box-selection";

export const SETTINGS_TABS = [
  "store",
  /** «Готовність до запуску» — лише власник (що ще заповнити перед першою реальною накладною). */
  "readiness",
  "sender",
  "carriers",
  "packaging",
  "dimensions",
  "automation",
  "staff",
  "notifications",
  "integrations",
  "history",
  "backup",
] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

/** «all» — усі категорії однією сторінкою (посилання «Усі налаштування», пошук по сторінці на комп'ютері). */
export type SettingsView = SettingsTab | "all";

export function parseSettingsTab(value: string | null): SettingsView {
  if (value === "all") return "all";
  return (SETTINGS_TABS as readonly string[]).includes(value ?? "") ? (value as SettingsTab) : "store";
}

export interface BoxOverview {
  code: string;
  name: string;
  kind: string;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  tareWeightGrams: number | null;
  maxWeightGrams: number | null;
}

/** Коробки, запам'ятовані для нестандартного складу (packaging/box-memory.server.ts), з назвою коробки. */
export async function loadBoxMemoryView(db: DbOrTx) {
  const [entries, boxes] = [await listBoxMemory(db), await db.select({ id: packagingMaterials.id, name: packagingMaterials.name }).from(packagingMaterials)];
  return entries.map(({ boxId, ...e }) => ({ ...e, box: boxes.find((b) => b.id === boxId)?.name ?? "—" }));
}

/** Активні коробки й конверти складу (без собівартості). */
export async function loadBoxOverview(db: DbOrTx): Promise<BoxOverview[]> {
  const rows = await db
    .select()
    .from(packagingMaterials)
    .where(and(eq(packagingMaterials.active, true), inArray(packagingMaterials.kind, [...BOX_KINDS])))
    .orderBy(packagingMaterials.name);
  return rows.map((r) => ({
    code: r.code,
    name: r.name,
    kind: r.kind,
    lengthMm: r.innerLengthMm,
    widthMm: r.innerWidthMm,
    heightMm: r.innerHeightMm,
    tareWeightGrams: r.tareWeightGrams,
    maxWeightGrams: r.maxWeightGrams,
  }));
}

export const HISTORY_FILTERS = ["all", "settings", "shipments", "orders", "warehouse", "shopify"] as const;
export type HistoryFilter = (typeof HISTORY_FILTERS)[number];
export const HISTORY_LIMIT = 100;

export function parseHistoryFilter(value: string | null): HistoryFilter {
  return (HISTORY_FILTERS as readonly string[]).includes(value ?? "") ? (value as HistoryFilter) : "all";
}

function filterCondition(filter: HistoryFilter): SQL | undefined {
  switch (filter) {
    case "all":
      return undefined;
    case "settings":
      return or(like(auditLog.action, "settings.%"), eq(auditLog.entityType, "settings"));
    case "shipments":
      return or(like(auditLog.action, "shipment%"), eq(auditLog.entityType, "shipment"));
    case "orders":
      return eq(auditLog.entityType, "order");
    case "warehouse":
      return or(like(auditLog.action, "inventory%"), like(auditLog.action, "packaging%"), like(auditLog.action, "packing%"), like(auditLog.action, "production%"), like(auditLog.action, "warehouse%"));
    case "shopify":
      return or(like(auditLog.action, "shopify%"), like(auditLog.action, "store%"));
  }
}

export interface HistoryEntry {
  id: number;
  at: string;
  action: string;
  entityType: string;
  /** Скорочений ідентифікатор об'єкта (без персональних даних). */
  entityRef: string | null;
  actor: { kind: "system" | "ai" | "owner" | "named" | "unknown"; name: string | null };
}

/** Останні дії (лише власник — перевіряє сторінка). Імена — лише з таблиці працівників (не персональні дані покупців). */
export async function loadHistory(db: DbOrTx, viewer: Actor, filter: HistoryFilter): Promise<HistoryEntry[]> {
  const rows = await db
    .select({
      id: auditLog.id,
      actorType: auditLog.actorType,
      actorId: auditLog.actorId,
      action: auditLog.action,
      entityType: auditLog.entityType,
      entityId: auditLog.entityId,
      createdAt: auditLog.createdAt,
    })
    .from(auditLog)
    .where(filterCondition(filter))
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(HISTORY_LIMIT);
  const shopifyIds = [...new Set(rows.map((r) => r.actorId).filter((id) => id.startsWith("shopify:")).map((id) => id.slice("shopify:".length)))];
  const staff = shopifyIds.length
    ? await db
        .select({ shopifyUserId: staffMembers.shopifyUserId, displayName: staffMembers.displayName, role: staffMembers.role })
        .from(staffMembers)
        .where(inArray(staffMembers.shopifyUserId, shopifyIds))
    : [];
  const names = new Map(staff.map((s) => [`shopify:${s.shopifyUserId}`, s]));
  return rows.map((r) => {
    let actor: HistoryEntry["actor"];
    if (r.actorType === "system") actor = { kind: "system", name: null };
    else if (r.actorType === "ai") actor = { kind: "ai", name: null };
    else if (names.has(r.actorId)) actor = { kind: "named", name: names.get(r.actorId)!.displayName };
    else if (r.actorId === viewer.id && viewer.role === "owner") actor = { kind: "owner", name: null };
    else actor = { kind: "unknown", name: null };
    const ref = r.entityId ? (r.entityId.length > 12 ? `…${r.entityId.slice(-8)}` : r.entityId) : null;
    return {
      id: r.id,
      at: r.createdAt.toISOString(),
      action: r.action,
      entityType: r.entityType,
      entityRef: ref,
      actor,
    };
  });
}
