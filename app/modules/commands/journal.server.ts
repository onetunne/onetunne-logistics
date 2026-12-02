/**
 * Етап 7 (S7-1): журнал команд (`command_journal`, docs/stage7-design.md §9) — рядок на КОЖЕН виклик інструмента
 * (усі канали), зокрема відмови до автентифікації (актор null; пише S7-2 з маршруту).
 *
 * Що зберігається: назва з каталогу (невідома — `unknown`), канал, актор (id + роль), результат, тривалість, довжина
 * відповіді, SHA-256 канонічного входу, id масової операції. НІКОЛИ: сирий вхід, текст запиту, персональні дані, суми,
 * текст помилки. Запис журналу не зриває відповідь інструмента: збій лише логується (без тексту SQL і параметрів).
 * Зберігання — JOURNAL_RETENTION_DAYS (180 днів, D5): `purgeCommandJournal` викликає щоденне завдання `commands.purge`.
 */
import { createHash } from "node:crypto";
import { lt, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { commandJournal } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { logger } from "~/lib/logger.server";
import { commandToolByName } from "./catalog";
import { JOURNAL_RETENTION_DAYS } from "./limits";
import { JOURNAL_UNKNOWN_TOOL, type ActorRole, type CommandChannel, type JournalOutcome, type ToolErrorCode } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Той самий шаблон, що CHECK command_journal_tool_chk. */
const TOOL_COLUMN_RE = /^[a-z][a-z0-9_]{0,63}$/;
/** Межа глибини канонізації (вхід уже обмежений 8 КБ; глибше — помилка програміста або атака). */
const MAX_CANONICAL_DEPTH = 32;

/**
 * Канонічний JSON (§9): ключі об'єктів за абеткою рекурсивно, масиви — як є, без пробілів. undefined у полі об'єкта
 * пропускається (як JSON.stringify); не-JSON значення (функції, symbol, bigint) — помилка програміста.
 */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_CANONICAL_DEPTH) throw new RangeError("canonicalJson: too deep");
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      return Number.isFinite(value) ? JSON.stringify(value) : "null";
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v, depth + 1))).join(",")}]`;
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v, depth + 1)}`).join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported ${typeof value}`);
  }
}

/** SHA-256 (hex) рядка UTF-8. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Відбиток входу для журналу: undefined (тіла не було) → null; JSON-значення → SHA-256 канонічного JSON. Сирий текст
 * тіла, що не є JSON, хешує маршрут сам (`sha256Hex(rawBody)`) — §9.
 */
export function inputSha256(input: unknown): string | null {
  if (input === undefined) return null;
  try {
    return sha256Hex(canonicalJson(input));
  } catch {
    // Не-JSON (неможливо після JSON.parse) — хеш рядкового подання, щоб рядок журналу все одно був.
    return sha256Hex(String(input));
  }
}

/** Код помилки інструмента → результат у журналі (JOURNAL_OUTCOMES). */
export function journalOutcomeFor(code: ToolErrorCode | "ok"): JournalOutcome {
  switch (code) {
    case "ok":
      return "ok";
    case "invalid_input":
      return "invalid";
    case "forbidden":
    case "owner_only":
      return "forbidden";
    case "not_found":
      return "not_found";
    case "unknown_tool":
      return "unknown_tool";
    case "too_large":
      return "too_large";
    case "origin_denied":
      return "origin_denied";
    case "unauthenticated":
      return "unauthenticated";
    case "method_not_allowed":
      return "method_not_allowed";
    case "unavailable":
    case "error":
      return "error";
  }
}

/**
 * Назва для стовпця `tool`: лише точна назва з каталогу, інакше `unknown` (сирий текст запиту не зберігається —
 * навіть якщо він випадково відповідає шаблону CHECK).
 */
export function journalToolName(name: string | null | undefined): string {
  if (!name) return JOURNAL_UNKNOWN_TOOL;
  const tool = commandToolByName(name);
  return tool && TOOL_COLUMN_RE.test(tool.name) ? tool.name : JOURNAL_UNKNOWN_TOOL;
}

export interface CommandJournalEntry {
  channel: CommandChannel;
  /** Назва з запиту або каталогу — журналюється лише точна назва каталогу (інакше `unknown`). */
  tool: string | null;
  /** null — відмова до автентифікації (origin_denied, unauthenticated, method_not_allowed …). */
  actor: Pick<Actor, "id" | "role"> | null;
  outcome: JournalOutcome;
  durationMs: number;
  /** Довжина тіла відповіді в символах; null — тіла немає. */
  responseChars: number | null;
  /** SHA-256 канонічного входу (inputSha256) або сирого тіла; null — тіла не було. */
  inputSha256: string | null;
  /** Масова операція (ot_operation_status); лише uuid, інакше null. */
  operationId?: string | null;
  at?: Date;
}

/** Нормалізований рядок для вставки (чиста функція — перевіряє тест «без ПД і сум»). */
export function journalRow(entry: CommandJournalEntry): typeof commandJournal.$inferInsert {
  const role: ActorRole | null = entry.actor ? (entry.actor.role === "owner" ? "owner" : "staff") : null;
  const actorId = entry.actor ? String(entry.actor.id).slice(0, 200) || "unknown" : null;
  const sha = entry.inputSha256 && /^[0-9a-f]{64}$/.test(entry.inputSha256) ? entry.inputSha256 : null;
  const op = entry.operationId && UUID_RE.test(entry.operationId) ? entry.operationId.toLowerCase() : null;
  return {
    ...(entry.at ? { at: entry.at } : {}),
    channel: entry.channel,
    tool: journalToolName(entry.tool),
    actorId,
    actorRole: role,
    outcome: entry.outcome,
    durationMs: Math.max(0, Math.round(Number.isFinite(entry.durationMs) ? entry.durationMs : 0)),
    responseChars: entry.responseChars === null ? null : Math.max(0, Math.trunc(entry.responseChars)),
    inputSha256: sha,
    operationId: op,
  };
}

/**
 * Пише рядок журналу. Збій запису НЕ зриває відповідь (лише лог без тексту помилки й параметрів SQL): журнал —
 * спостереження, а не умова виконання читання. Повертає, чи записано.
 */
export async function writeCommandJournal(db: DbOrTx, entry: CommandJournalEntry): Promise<boolean> {
  try {
    await db.insert(commandJournal).values(journalRow(entry));
    return true;
  } catch (e) {
    logger.warn("commands.journal_failed", { tool: journalToolName(entry.tool), outcome: entry.outcome, kind: e instanceof Error ? e.name : typeof e });
    return false;
  }
}

/** Видаляє рядки журналу, старші за JOURNAL_RETENTION_DAYS (D5). Повертає кількість видалених. */
export async function purgeCommandJournal(db: DbOrTx, now: Date, retentionDays: number = JOURNAL_RETENTION_DAYS): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  const deleted = await db.delete(commandJournal).where(lt(commandJournal.at, cutoff)).returning({ id: commandJournal.id });
  return deleted.length;
}

/** Кількість рядків журналу (для тестів і сторінки стану; без деталей). */
export async function countCommandJournal(db: DbOrTx): Promise<number> {
  const [row] = await db.select({ c: sql<number>`count(*)::int` }).from(commandJournal);
  return Number(row?.c ?? 0);
}
