/**
 * Етап 6, S5 (R8-30), лише справжній PostgreSQL (TEST_DATABASE_URL): «Додати код» (addPartnerCode) блокує рядок партнера
 * і потім бере FINO замовлень із цим кодом (resyncOrders → lockFinanceOrders). Синхронізація замовлення тримає FINO і
 * вставляє рядок із FK на партнера (події винагороди / атрибуція) — перевірка FK бере FOR KEY SHARE на тому самому
 * рядку. З FOR UPDATE це цикл (рядок партнера → FINO проти FINO → KEY SHARE) і 40P01; з FOR NO KEY UPDATE KEY SHARE
 * не конфліктує — синхронізація завершується, потім «Додати код» продовжує.
 */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { partnerCodes, partnerCommissionEvents } from "~/db/schema";
import { lockFinanceOrder } from "~/modules/finance/core/locks.server";
import { addPartnerCode } from "~/modules/partners/partners.server";
import { createTestEnv, type TestEnv } from "../../helpers";
import { g1Order, makePartner, ownerCtx, setFacts, setFinance } from "./helpers";

class Rollback extends Error {}

describe.skipIf(!process.env.TEST_DATABASE_URL)("R8-30 — partner row lock vs order sync FK (PostgreSQL)", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  });
  afterAll(async () => {
    await env.close();
  });

  /** Чекає, доки інша транзакція стане в чергу на advisory-блокування (FINO). */
  async function waitForAdvisoryWaiter(timeoutMs = 10_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const rows = (await env.handle.db.execute(
        sql`select count(*)::int as c from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'`,
      )) as unknown as { rows?: Array<{ c: number }> } | Array<{ c: number }>;
      const list = Array.isArray(rows) ? rows : (rows.rows ?? []);
      if (Number(list[0]?.c ?? 0) > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("addPartnerCode never waited for FINO");
  }

  it("addPartnerCode waiting for FINO does not block an order sync's FK check on the partner row (no 40P01)", async () => {
    const db = env.handle.db;
    const p = await makePartner(env, { codes: [{ source: "discount_code", code: "DLKA" }] });
    const o = await g1Order(env, "DLKA");
    await setFacts(db, o, { discountCodes: ["dlka", "dlkb"] });
    await setFinance(db, o, { state: "open" });

    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // «Синхронізація замовлення»: FINO(o), потім (коли addPartnerCode уже тримає рядок партнера й чекає FINO) — вставка
    // рядка з FK на партнера; відкат у кінці, щоб не залишати вигаданої події.
    const holder = db.transaction(async (tx) => {
      await lockFinanceOrder(tx, o);
      locked();
      await waitForAdvisoryWaiter();
      await tx.insert(partnerCommissionEvents).values({
        partnerId: p,
        orderId: o,
        n: 900,
        kind: "manual",
        base: "0.00",
        rateBp: 0,
        amount: "0.00",
        currency: "EUR",
        recognizedOn: "2026-10-05",
        idempotencyKey: `test:${randomUUID()}`,
      });
      throw new Rollback();
    });
    await isLocked;
    const adding = addPartnerCode(ownerCtx(env, "2026-11-28T10:00:00Z"), { partnerId: p, source: "discount_code", code: "DLKB" });
    const [h, a] = await Promise.allSettled([holder, adding]);
    // Синхронізація дійшла до власного відкату (FK-перевірка не чекала на рядок партнера) — не 40P01.
    expect(h.status).toBe("rejected");
    expect((h as PromiseRejectedResult).reason).toBeInstanceOf(Rollback);
    expect(a.status).toBe("fulfilled");
    expect((await db.select({ code: partnerCodes.code }).from(partnerCodes).where(eq(partnerCodes.partnerId, p))).map((c) => c.code).sort()).toEqual(["DLKA", "DLKB"]);
    expect(await db.select().from(partnerCommissionEvents).where(eq(partnerCommissionEvents.n, 900))).toEqual([]);
  }, 30_000);
});
