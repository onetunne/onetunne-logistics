/**
 * Етап 7 (S7-1): `ot_packing_queue` — лічильники черги пакування (docs/stage7-design.md §5.1 №7).
 *
 * Лічильники вкладок — САМЕ з listPackingQueue (modules/packing/queue.server.ts; ті самі правила вкладок і фільтр
 * країни, що на сторінці «Комплектація»), рядки сторінки не використовуються (pageSize 1). Терміновість і найдовше
 * очікування — один додатковий запит по вкладці «queue» (статуси PACKING_QUEUE_STATUSES зі створеною активною
 * накладною — той самий вираз, що countPackingQueue). Без міста й будь-яких даних покупця.
 */
import { sql } from "drizzle-orm";
import { PACKING_QUEUE_STATUSES } from "~/modules/packing/constants";
import { QUEUE_TABS } from "~/modules/packing/queue-filters";
import { listPackingQueue } from "~/modules/packing/queue.server";
import type { ServiceContext } from "~/server/types";
import type { ToolOutput, ToolParsedInput } from "../catalog";
import { appLink, pathWithQuery } from "../projections/links";
import { andAll, statusIn } from "./order-sql.server";

type Output = ToolOutput<"ot_packing_queue">;

const rowsOf = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));
const HOUR_MS = 60 * 60 * 1000;

export async function loadPackingQueueSummary(ctx: ServiceContext, input: ToolParsedInput<"ot_packing_queue">): Promise<Output> {
  const country = input.country ?? null;
  const queue = await listPackingQueue(ctx, { tab: "queue", priority: null, country, model: null, color: null, worker: null, q: "", page: 1 }, { pageSize: 1 });
  const rows = rowsOf<{ priority: number; n: number; oldest: Date | string | null }>(
    await ctx.db.execute(sql`select "orders"."priority" as priority, count(*)::int as n, min("orders"."placed_at") as oldest
      from "orders" where ${andAll([
        statusIn(PACKING_QUEUE_STATUSES),
        sql`exists (select 1 from "shipments" s where s."order_id" = "orders"."id" and s."status" = 'created')`,
        ...(country ? [sql`"orders"."ship_country_code" = ${country}`] : []),
      ])}
      group by "orders"."priority"`),
  );
  const count = (p: number) => Number(rows.find((r) => Number(r.priority) === p)?.n ?? 0);
  const oldest = rows.map((r) => (r.oldest ? new Date(r.oldest).getTime() : Number.NaN)).filter((t) => Number.isFinite(t));
  const oldestMs = oldest.length ? Math.min(...oldest) : null;
  return {
    tabs: QUEUE_TABS.map((tab) => ({ tab, count: queue.counts[tab] ?? 0 })),
    urgent: count(2),
    high: count(1),
    oldestWaitingHours: oldestMs === null ? null : Math.max(0, Math.floor((ctx.now().getTime() - oldestMs) / HOUR_MS)),
    links: [appLink(pathWithQuery("/picking", { country }), "Packing queue")],
  };
}

