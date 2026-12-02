/**
 * Етап 6, S5 (R7-27): `jobs.last_error` (і текст для onDead) — лише безпечна частина помилки, як у журналі (`redact`):
 * назва / код SQLSTATE / перший рядок без параметрів. docs/stage6-design.md §14.2: «корисне навантаження й помилки —
 * лише id і коди (`jobs.last_error` не маскується)». До виправлення обробник черги зберігав `e.message` повністю:
 * помилка запиту Drizzle — «Failed query: <SQL> params: <значення>», і сторінка «Синхронізація Shopify» показувала її.
 * Справжній шлях: runJobsOnce → обробник кидає помилку справжнього запиту → failJob → jobs.last_error. Дані вигадані.
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { jobs } from "~/db/schema";
import { DomainError } from "~/lib/errors";
import { ShopifyApiError } from "~/integrations/shopify/admin-client.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { jobErrorMessage, runJobsOnce } from "~/modules/jobs/worker.server";
import { openTestDatabase } from "../helpers";

let h: DatabaseHandle;
beforeAll(async () => {
  h = await openTestDatabase();
});
afterAll(async () => {
  await h.close();
});

const FICTIONAL_PARAM = "Fictional Street 77, +380 50 000 00 00";

async function lastErrorOf(type: string): Promise<string | null> {
  const [row] = await h.db.select({ lastError: jobs.lastError, status: jobs.status }).from(jobs).where(eq(jobs.type, type));
  return row?.lastError ?? null;
}

describe("R7-27: jobs.last_error never stores SQL text or query parameters", () => {
  it("a failing SQL statement inside a job handler: only the safe message and SQLSTATE are stored (also passed to onDead)", async () => {
    await enqueueJob(h.db, "t.finance_sql_failure", { orderId: "00000000-0000-4000-8000-000000000001" }, { maxAttempts: 1 });
    const dead: string[] = [];
    await runJobsOnce(h.db, {
      "t.finance_sql_failure": {
        // Справжній запит, що падає з параметром (22P02 — invalid input syntax for type integer).
        run: async () => {
          await h.db.execute(sql`select ${FICTIONAL_PARAM}::int as amount_minor`);
        },
        onDead: async (_job, error) => void dead.push(error),
      },
    });
    const stored = await lastErrorOf("t.finance_sql_failure");
    expect(stored).not.toBeNull();
    for (const leak of ["select", "amount_minor", "params", "Fictional", "+380", "::int"]) expect(stored!.toLowerCase()).not.toContain(leak.toLowerCase());
    expect(stored).toMatch(/22P02/);
    expect(dead).toEqual([stored]);
  });

  it("jobErrorMessage: Drizzle-style query error → «Database query failed [code]»", () => {
    const cause = Object.assign(new Error('invalid input syntax for type integer: "x"'), { code: "22P02" });
    const e = Object.assign(new Error(`Failed query: insert into finance_entries (amount) values ($1)\nparams: ${FICTIONAL_PARAM}`), { cause });
    expect(jobErrorMessage(e)).toBe("Database query failed [22P02]");
  });

  it("jobErrorMessage keeps useful first lines and codes, masks contacts and drops further lines", () => {
    expect(jobErrorMessage(new ShopifyApiError("throttled", true, "THROTTLED"))).toBe("throttled [THROTTLED]");
    expect(jobErrorMessage(new Error("Zip is invalid\nsecond line with details"))).toBe("Zip is invalid");
    expect(jobErrorMessage(new Error("Customer test@example.com phone +380 50 000 00 00"))).toBe("Customer [email] phone [phone]");
    expect(jobErrorMessage("plain string failure")).toBe("plain string failure");
    expect(jobErrorMessage(new DomainError("job.unknownType", 500))).not.toContain("\n");
  });

  it("a Shopify error message (useful to the owner) is still stored readably", async () => {
    await enqueueJob(h.db, "t.shopify_reject", {}, { maxAttempts: 1 });
    await runJobsOnce(h.db, {
      "t.shopify_reject": {
        run: async () => {
          throw new ShopifyApiError("Webhook topic COLLECTIONS_UPDATE requires a scope", false, "ACCESS_DENIED");
        },
      },
    });
    expect(await lastErrorOf("t.shopify_reject")).toBe("Webhook topic COLLECTIONS_UPDATE requires a scope [ACCESS_DENIED]");
  });
});
