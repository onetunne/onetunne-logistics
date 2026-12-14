/**
 * Історія проблеми (issue_events): виявлено, погіршилось / покращилось, сповіщено власника, вирішено вручну /
 * автоматично, знову відкрито, приховано, коментар. Запис — пакетом (один INSERT), читання — один запит на сторінку
 * (останні N подій кожної проблеми, без N+1).
 *
 * Без персональних даних покупця: params — коди, рівні, кількості, тривалості; примітка — текст працівника, маскований
 * (maskFreeTextNote: email, телефони, IBAN, картки, довгі числа) і обрізаний до 500 символів; у audit_log і журнали бота
 * примітка не потрапляє.
 */
import { inArray, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { issueEvents, type IssueEventType } from "~/db/schema";
import type { Actor } from "~/domain/permissions";
import { maskFreeTextNote } from "~/modules/privacy/notes";

export const ISSUE_NOTE_MAX_LENGTH = 500;
/** Подій історії кожної проблеми на сторінці «Проблеми» / в картці бота. */
export const ISSUE_HISTORY_LIMIT = 10;

export type IssueEventParams = Record<string, string | number | boolean | null>;

export interface IssueEventInput {
  issueId: string;
  orderId: string | null;
  type: IssueEventType;
  /** Хто: людина (id і показуване ім'я) або система (null / SYSTEM_ACTOR). */
  actor?: Pick<Actor, "kind" | "id" | "displayName"> | null;
  params?: IssueEventParams;
  note?: string | null;
  at: Date;
}

export interface IssueHistoryEntry {
  id: string;
  issueId: string;
  type: IssueEventType;
  /** null — система (детектор, автоматичне закриття). */
  actorName: string | null;
  system: boolean;
  params: IssueEventParams;
  note: string | null;
  createdAt: Date;
}

/** Примітка людини: маскування персональних даних і обрізання (порожня → null). */
export function cleanIssueNote(note: string | null | undefined): string | null {
  return maskFreeTextNote(note, ISSUE_NOTE_MAX_LENGTH);
}

function actorFields(actor: IssueEventInput["actor"]): { actorId: string | null; actorName: string | null } {
  if (!actor || actor.kind === "system") return { actorId: actor?.id ?? "system", actorName: null };
  return { actorId: actor.id.slice(0, 200), actorName: actor.displayName.trim().slice(0, 120) || null };
}

export async function addIssueEvents(db: DbOrTx, rows: readonly IssueEventInput[]): Promise<void> {
  if (rows.length === 0) return;
  await db.insert(issueEvents).values(
    rows.map((r) => ({
      issueId: r.issueId,
      orderId: r.orderId,
      type: r.type,
      ...actorFields(r.actor),
      params: r.params ?? {},
      note: cleanIssueNote(r.note),
      createdAt: r.at,
    })),
  );
}

/** Останні `limit` подій кожної проблеми (за часом, від старіших до новіших). */
export async function loadIssueHistory(db: DbOrTx, issueIds: readonly string[], limit = ISSUE_HISTORY_LIMIT): Promise<Map<string, IssueHistoryEntry[]>> {
  const out = new Map<string, IssueHistoryEntry[]>();
  const ids = [...new Set(issueIds)];
  if (ids.length === 0) return out;
  const ranked = db
    .select({
      id: issueEvents.id,
      issueId: issueEvents.issueId,
      type: issueEvents.type,
      actorId: issueEvents.actorId,
      actorName: issueEvents.actorName,
      params: issueEvents.params,
      note: issueEvents.note,
      createdAt: issueEvents.createdAt,
      rn: sql<number>`row_number() over (partition by ${issueEvents.issueId} order by ${issueEvents.createdAt} desc, ${issueEvents.id} desc)`.as("rn"),
    })
    .from(issueEvents)
    .where(inArray(issueEvents.issueId, ids))
    .as("ranked");
  const rows = await db
    .select()
    .from(ranked)
    .where(sql`${ranked.rn} <= ${Math.max(1, limit)}`)
    .orderBy(ranked.issueId, ranked.createdAt, ranked.id);
  for (const r of rows) {
    const list = out.get(r.issueId) ?? [];
    list.push({
      id: r.id,
      issueId: r.issueId,
      type: r.type,
      actorName: r.actorName,
      system: !r.actorName,
      params: r.params ?? {},
      note: r.note,
      createdAt: r.createdAt,
    });
    out.set(r.issueId, list);
  }
  return out;
}
