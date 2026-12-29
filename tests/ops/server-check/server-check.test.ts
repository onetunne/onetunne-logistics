/** /ops/check (modules/ops): підпис, відмови, відсутність персональних даних і запису. Дані вигадані. */
import { generateKeyPairSync, sign } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { openPostgres, openPostgresReadOnly } from "~/db/client.server";
import { orders } from "~/db/schema";
import { can, PERMISSIONS } from "~/domain/permissions";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { OPS_ACTOR, OPS_SIGNATURE_WINDOW_MS, OpsNonces, opsSigningString, verifyOpsRequest, type OpsRequest } from "~/modules/ops/access.server";
import { opsInputSchema, runOpsCheck } from "~/modules/ops/checks.server";
import { OPS_KEYS } from "~/modules/ops/keys";
import { createTestEnv, type TestEnv } from "../../helpers";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const keys = [{ id: "t", publicKey: publicKey.export({ format: "jwk" }).x!, expiresAt: "2030-01-01T00:00:00Z" }];
const NOW = Date.parse("2026-12-29T14:00:00Z");
let counter = 0;

function signed(over: Partial<OpsRequest> = {}, at = NOW): OpsRequest {
  const base = { method: "POST", host: "app.example.test", path: "/ops/check", body: '{"check":"status"}' };
  const time = String(at);
  const nonce = `nonce-${String(++counter).padStart(16, "0")}`;
  const signature = sign(null, Buffer.from(opsSigningString(base, time, nonce)), privateKey).toString("base64url");
  return { ...base, headers: { key: "t", time, nonce, signature }, ...over };
}

describe("signed access", () => {
  const check = (r: OpsRequest, nonces = new OpsNonces(), now = NOW) => verifyOpsRequest(r, { now, nonces, keys });

  it("accepts a correct request once", () => {
    const nonces = new OpsNonces();
    const r = signed();
    expect(check(r, nonces)).toBe("t");
    expect(check(r, nonces)).toBeNull();
  });

  it("rejects a changed body, host, path or method, an old request, an unknown or expired key and missing headers", () => {
    expect(check(signed({ body: '{"check":"candidates"}' }))).toBeNull();
    expect(check(signed({ host: "other.example.test" }))).toBeNull();
    expect(check(signed({ path: "/app" }))).toBeNull();
    expect(check(signed({ method: "GET" }))).toBeNull();
    expect(check(signed({}, NOW - OPS_SIGNATURE_WINDOW_MS - 1))).toBeNull();
    const r = signed();
    expect(check({ ...r, headers: { ...r.headers, key: "x" } })).toBeNull();
    expect(check({ ...r, headers: { ...r.headers, signature: null } })).toBeNull();
    expect(verifyOpsRequest(signed(), { now: NOW, nonces: new OpsNonces(), keys: [{ ...keys[0]!, expiresAt: "2026-01-01T00:00:00Z" }] })).toBeNull();
    // Чужий підпис не проходить і з ключами застосунку.
    expect(verifyOpsRequest(signed(), { now: NOW, nonces: new OpsNonces(), keys: OPS_KEYS.map((k) => ({ ...k, id: "t" })) })).toBeNull();
  });

  it("the actor can look, but cannot change orders, waybills, settings, stock or staff", () => {
    expect(PERMISSIONS.filter((p) => can(OPS_ACTOR, p)).sort()).toEqual(
      ["finance.view", "orders.view", "problems.view", "settings.view", "warehouse.view", "waybills.create"].sort(),
    );
  });

  it("only the listed checks exist", () => {
    expect(opsInputSchema.safeParse({ check: "createWaybill", order: "1" }).success).toBe(false);
    expect(opsInputSchema.safeParse({ check: "status", sql: "x" }).success).toBe(false);
  });
});

describe("answers", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv();
    for (const n of ["#1001", "#1002"]) await validateOrderById(env.ctx(), await env.orderId(n));
  });
  afterAll(() => env?.close());
  const run = (input: unknown) =>
    runOpsCheck({ ...env.ctx(OPS_ACTOR), basePath: "/demo", locale: "uk" }, opsInputSchema.parse(input));

  it("carry no personal data of any order", async () => {
    const rows = await env.handle.db.select().from(orders);
    const answers = [await run({ check: "status" }), await run({ check: "cabinet" }), await run({ check: "candidates", days: 90, limit: 50 })];
    for (const r of rows.slice(0, 12)) answers.push(await run({ check: "order", order: r.orderNumber, quote: true }));
    for (const r of rows.slice(0, 6)) {
      answers.push(await run({ check: "whatIf", order: r.orderNumber, hsCode: "8714999000", description: "Steel part", parcel: { weightGrams: 2500, sizeMm: [400, 240, 210] } }));
    }
    // «Що, якщо» нічого не записує.
    expect(await env.handle.db.select().from(orders)).toEqual(rows);
    const text = JSON.stringify(answers);
    for (const r of rows) {
      for (const v of [r.email, r.contactPhone, r.shipPhone, r.shipLastName, r.shipAddress1, r.shipPostalCode, r.note]) {
        if (v && v.trim().length > 4) expect(text.includes(v), `value of ${r.orderNumber}`).toBe(false);
      }
    }
    expect((answers[2] as { count: number }).count).toBeGreaterThan(0);
    expect(answers[3]).toMatchObject({ found: true, preflight: { checks: expect.any(Array) } });
  });

  it("an unknown order is simply not found", async () => {
    expect(await run({ check: "order", order: "no-such" })).toEqual({ found: false });
  });
});

describe.runIf(process.env.TEST_DATABASE_URL)("read-only connection (PostgreSQL)", () => {
  it("PostgreSQL itself refuses any write", async () => {
    const url = process.env.TEST_DATABASE_URL!;
    const rw = await openPostgres(url, { migrate: false });
    const ro = await openPostgresReadOnly(url);
    try {
      await rw.db.execute(sql`create table if not exists ot_ro_probe (n int)`);
      await expect(ro.db.execute(sql`select count(*) from ot_ro_probe`)).resolves.toBeTruthy();
      await expect(ro.db.execute(sql`insert into ot_ro_probe values (1)`)).rejects.toMatchObject({ cause: { code: "25006" } });
      await expect(ro.db.transaction((tx) => tx.execute(sql`delete from ot_ro_probe`))).rejects.toMatchObject({ cause: { code: "25006" } });
    } finally {
      await rw.db.execute(sql`drop table if exists ot_ro_probe`);
      await ro.close();
      await rw.close();
    }
  });
});
