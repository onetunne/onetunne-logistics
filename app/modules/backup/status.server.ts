/**
 * Резервна копія: стан для вкладки «Імпорт і копія» й пункту «За бажанням» у «Готовності до запуску» — дата останнього
 * завантаження (журнал `backup.downloaded`) і ознака, що копія стара. На головній про копії не нагадуємо (рішення власника
 * 2026-12-28: лише за технічної потреби — платна база сама відновлюється за 3 дні). Без персональних даних.
 */
import { sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { activeBackupOperation, type BackupOperation } from "./access.server";
import { currentMigration, rowsOf, type MigrationInfo } from "./catalog.server";
import { BACKUP_MAX_UPLOAD_BYTES, BACKUP_REMIND_AFTER_DAYS, RESTORE_CONFIRM_WORDS } from "./format";
import { findRestoreBlockers, type RestoreBlockers } from "./restore.server";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface BackupStatus {
  /** Час останнього завантаження копії (ISO) або null — копії ще не було. */
  lastDownloadAt: string | null;
  /** Повних днів від останнього завантаження. */
  daysSince: number | null;
  /** Копії не було або вона старша за remindAfterDays днів. */
  stale: boolean;
  remindAfterDays: number;
}

/** Стан копії (один запит за індексом audit_log_entity_idx). */
export async function loadBackupStatus(db: DbOrTx, opts: { now?: Date } = {}): Promise<BackupStatus> {
  const [row] = rowsOf(
    await db.execute(sql`
      select max(created_at) as at from audit_log
      where entity_type = 'backup' and action = 'backup.downloaded'`),
  );
  const raw = row?.at;
  const at = raw instanceof Date ? raw : raw ? new Date(String(raw)) : null;
  const valid = at && !Number.isNaN(at.getTime()) ? at : null;
  const now = opts.now ?? new Date();
  const daysSince = valid ? Math.max(0, Math.floor((now.getTime() - valid.getTime()) / DAY_MS)) : null;
  return {
    lastDownloadAt: valid ? valid.toISOString() : null,
    daysSince,
    stale: daysSince === null || daysSince >= BACKUP_REMIND_AFTER_DAYS,
    remindAfterDays: BACKUP_REMIND_AFTER_DAYS,
  };
}

export interface BackupPageState extends BackupStatus {
  /** Чи можна відновлювати в цю базу (немає даних людей) і що саме заважає / буде замінено. */
  restore: RestoreBlockers;
  migration: Pick<MigrationInfo, "idx" | "tag"> | null;
  maxUploadBytes: number;
  confirmWords: typeof RESTORE_CONFIRM_WORDS;
  /** Інша операція з копією саме зараз (у цьому процесі). */
  busy: BackupOperation | null;
}

/** Повний стан блоку «Резервна копія бази» (лише власник — перевіряє маршрут). */
export async function loadBackupPageState(db: DbOrTx, opts: { now?: Date } = {}): Promise<BackupPageState> {
  const status = await loadBackupStatus(db, opts);
  const migration = await currentMigration(db);
  return {
    ...status,
    restore: await findRestoreBlockers(db),
    migration: migration ? { idx: migration.idx, tag: migration.tag } : null,
    maxUploadBytes: BACKUP_MAX_UPLOAD_BYTES,
    confirmWords: RESTORE_CONFIRM_WORDS,
    busy: activeBackupOperation(),
  };
}
