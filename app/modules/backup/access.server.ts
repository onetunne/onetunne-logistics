/**
 * Резервна копія — лише власник (як ключі й критичні налаштування): дозвіл settings.manage І роль owner. Працівник
 * (навіть із підробленим дозволом) отримує ForbiddenError → 403. Одна операція з копією на процес (завантаження,
 * перевірка чи відновлення): копія тримає транзакцію читання, перевірка й відновлення розпаковують до 2 ГіБ — на
 * екземплярі з 512 МБ пам'яті паралельні операції не потрібні.
 */
import { ForbiddenError, requirePermission, type Actor } from "~/domain/permissions";
import { DomainError } from "~/lib/errors";

export function canManageBackups(actor: Actor): boolean {
  return actor.role === "owner" && actor.permissions.has("settings.manage");
}

export function assertBackupOwner(actor: Actor): void {
  requirePermission(actor, "settings.manage");
  if (actor.role !== "owner") throw new ForbiddenError("settings.manage");
}

export type BackupOperation = "download" | "verify" | "restore";

const g = globalThis as unknown as { __otBackupSlot?: { op: BackupOperation; since: number } | null };

/** Зайняти єдиний слот операції з копією; null — інша операція ще триває. Звільнення — повернутою функцією (раз). */
export function tryAcquireBackupSlot(op: BackupOperation, now: number = Date.now()): (() => void) | null {
  if (g.__otBackupSlot) return null;
  const slot = { op, since: now };
  g.__otBackupSlot = slot;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (g.__otBackupSlot === slot) g.__otBackupSlot = null;
  };
}

export function backupBusyError(): DomainError {
  return new DomainError("backup.error.busy", 409);
}

/** Чи триває зараз операція з копією (для сторінки й тестів). */
export function activeBackupOperation(): BackupOperation | null {
  return g.__otBackupSlot?.op ?? null;
}
