import type { Actor } from "~/domain/permissions";
import type { DbOrTx } from "~/db/client.server";
import { auditLog } from "~/db/schema";
import { redact } from "~/lib/logger.server";

/**
 * Технічний журнал критичних дій. details — лише ідентифікатори/коди, без персональних даних
 * (додатково проходить через redact як захисна сітка). `opts.at` — час запису з годинника сервісу (ctx.now), коли
 * рядок читають як стан відносно того самого годинника (напр. збої опитування перевізника); типово — час бази.
 */
export async function writeAudit(
  db: DbOrTx,
  actor: Actor,
  action: string,
  entity: { type: string; id?: string | null },
  details: Record<string, unknown> = {},
  opts: { at?: Date } = {},
): Promise<void> {
  await db.insert(auditLog).values({
    actorType: actor.kind,
    actorId: actor.id,
    action,
    entityType: entity.type,
    entityId: entity.id ?? null,
    details: redact(details) as Record<string, unknown>,
    ...(opts.at ? { createdAt: opts.at } : {}),
  });
}
