/**
 * Етап 7 (S7-3): коди результатів масових операцій (закритий перелік, CHECK бази, переклади) і відновлення
 * збереженого актора (ті самі правила, що resolveShopifyActor, але без реєстрації працівника). Дані вигадані.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { staffMembers } from "~/db/schema";
import { PERMISSIONS } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { resolveStoredActor } from "~/modules/bulk-operations/actor.server";
import { BULK_BLOCK_CODES, BULK_RESULT_CODES, domainErrorOutcome, finalStatusFor, isBulkResultCode, waybillOutcome } from "~/modules/bulk-operations/codes";
import { BULK_KINDS, BULK_PAGE_KINDS, BULK_STATUSES, BULK_ITEM_STATUSES } from "~/modules/commands/types";
import { DEMO_ACTORS, resolveShopifyActor, resolveShopifyActorReadOnly } from "~/server/context.server";
import type { ShipmentRow } from "~/modules/orders/repository.server";
import { createTestEnv, type TestEnv } from "../../helpers";

const CODE_RE = /^[a-z][A-Za-z0-9_.]{0,79}$/;

describe("bulk result codes", () => {
  it("every code matches the database CHECK and has uk/en labels; block codes are result codes", () => {
    for (const code of BULK_RESULT_CODES) {
      expect(code, code).toMatch(CODE_RE);
      for (const locale of ["uk", "en"] as const) expect(DICTIONARIES[locale][`bulkOp.code.${code}`], `${locale} ${code}`).toBeTruthy();
    }
    for (const code of BULK_BLOCK_CODES) expect(isBulkResultCode(code)).toBe(true);
    expect(isBulkResultCode("Carrier said: bad address")).toBe(false);
  });

  it("page and status labels exist for every kind, status, item status and confirm button", () => {
    const keys = [
      ...BULK_PAGE_KINDS.flatMap((k) => [`bulkOp.title.${k}`, `bulkOp.subtitle.${k}`]),
      ...BULK_KINDS.map((k) => `bulkOp.confirm.button.${k}`),
      ...BULK_STATUSES.map((s) => `bulkOp.status.${s}`),
      ...BULK_ITEM_STATUSES.map((s) => `bulkOp.itemStatus.${s}`),
      ...["not_found", "other_actor", "not_previewed", "expired", "stale", "digest_mismatch", "forbidden", "carrier_not_configured", "busy"].map((r) => `bulkOp.refusal.${r}`),
      ...["actor_forbidden", "job_dead"].map((c) => `bulkOp.progress.error.${c}`),
      ...["waiting_waybill", "waiting_handover", "tracking_stale", "delivery_problem"].map((d) => `bulkOp.delay.${d}`),
    ];
    for (const locale of ["uk", "en"] as const) expect(keys.filter((k) => !DICTIONARIES[locale][k]), locale).toEqual([]);
  });

  it("createWaybill results map to item states (already_exists is not an error)", () => {
    const s = { id: "00000000-0000-4000-8000-000000000001" } as ShipmentRow;
    expect(waybillOutcome({ kind: "created", shipment: s })).toEqual({ status: "done", code: "created", shipmentId: s.id });
    expect(waybillOutcome({ kind: "recovered", shipment: s })).toEqual({ status: "done", code: "recovered", shipmentId: s.id });
    expect(waybillOutcome({ kind: "already_exists", shipment: s })).toEqual({ status: "already_exists", code: "already_exists", shipmentId: s.id });
    expect(waybillOutcome({ kind: "blocked", reason: "shipper_incomplete" })).toEqual({ status: "skipped", code: "blocked.shipper_incomplete" });
    expect(waybillOutcome({ kind: "rejected", shipment: s, message: "Street: John Smith 12" })).toEqual({ status: "failed", code: "carrier_rejected", shipmentId: s.id });
    expect(waybillOutcome({ kind: "not_created", shipment: null, message: "x" })).toEqual({ status: "failed", code: "carrier_not_created", shipmentId: null });
    expect(waybillOutcome({ kind: "unknown", shipment: s })).toMatchObject({ status: "failed", code: "carrier_unknown_outcome" });
    expect(domainErrorOutcome("order.notValidatable")).toEqual({ status: "skipped", code: "blocked.status" });
    expect(domainErrorOutcome("tracking.carrierUnavailable")).toEqual({ status: "failed", code: "carrier_unavailable" });
    expect(domainErrorOutcome("some.unknown.code")).toEqual({ status: "failed", code: "error" });
    expect(finalStatusFor({ skipped: 0, failed: 0 })).toBe("completed");
    expect(finalStatusFor({ skipped: 1, failed: 0 })).toBe("completed_with_errors");
  });
});

describe("resolveStoredActor (no staff registration, current permissions)", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  }, 60_000);
  afterAll(async () => {
    await env.close();
  });

  it("demo actors are exactly DEMO_ACTORS looked up by id (and only in demo mode)", async () => {
    const ids = Object.values(DEMO_ACTORS).map((make) => make().id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const key of ["owner", "staff"] as const) {
      const expected = DEMO_ACTORS[key]();
      const actual = await resolveStoredActor(env.handle.db, expected.id, { mode: "demo", ownerIds: new Set() });
      expect(actual).toEqual(expected);
      expect(await resolveStoredActor(env.handle.db, expected.id, { mode: "production", ownerIds: new Set() })).toBeNull();
    }
    for (const bogus of ["constructor", "__proto__", "toString", "system", "test-owner"]) {
      expect(await resolveStoredActor(env.handle.db, bogus, { mode: "demo", ownerIds: new Set() })).toBeNull();
    }
  });

  it("Shopify actors: owner by OWNER ids, active staff with overrides, inactive staff without permissions; nothing is inserted", async () => {
    const owner = await resolveStoredActor(env.handle.db, "shopify:9100", { mode: "production", ownerIds: new Set(["9100"]) });
    expect(owner).toMatchObject({ role: "owner" });
    expect([...owner!.permissions].sort()).toEqual([...PERMISSIONS].sort());

    // Рядка працівника немає → типовий «Працівник» (як resolveShopifyActor), без вставки рядка.
    const unknown = await resolveStoredActor(env.handle.db, "shopify:9200", { mode: "production", ownerIds: new Set() });
    expect(unknown).toMatchObject({ role: "staff" });
    expect(await env.handle.db.select().from(staffMembers)).toHaveLength(0);

    await env.handle.db.insert(staffMembers).values({ shopifyUserId: "9300", displayName: "Fictional staff", role: "staff", permissionOverrides: { revoke: ["orders.bulk"] } });
    const limited = await resolveStoredActor(env.handle.db, "shopify:9300", { mode: "production", ownerIds: new Set() });
    expect(limited!.permissions.has("orders.bulk")).toBe(false);
    expect(limited!.permissions.has("orders.view")).toBe(true);
    const [row] = await env.handle.db.select().from(staffMembers).where(eq(staffMembers.shopifyUserId, "9300"));
    expect(row!.lastSeenAt).toBeNull();

    await env.handle.db.update(staffMembers).set({ active: false }).where(eq(staffMembers.shopifyUserId, "9300"));
    const inactive = await resolveStoredActor(env.handle.db, "shopify:9300", { mode: "production", ownerIds: new Set() });
    expect(inactive!.permissions.size).toBe(0);

    for (const bogus of ["shopify:", "shopify:unknown", "9300", "shopify:93 00", "demo-owner"]) {
      expect(await resolveStoredActor(env.handle.db, bogus, { mode: "production", ownerIds: new Set() }), bogus).toBeNull();
    }
  });

  it("resolveShopifyActorReadOnly (context.server) = resolveShopifyActor rules, without insert or last_seen_at", async () => {
    const owners = new Set(["9400"]);
    const perms = (a: { role: string; permissions: ReadonlySet<string> }) => ({ role: a.role, permissions: [...a.permissions].sort() });
    await env.handle.db.insert(staffMembers).values([
      { shopifyUserId: "9410", displayName: "Fictional limited", role: "staff", permissionOverrides: { revoke: ["orders.bulk"], grant: ["waybills.manage"] } },
      { shopifyUserId: "9420", displayName: "Fictional off", role: "staff", active: false },
      { shopifyUserId: "9430", displayName: "Fictional co-owner", role: "owner" },
    ]);
    const before = await env.handle.db.select().from(staffMembers).orderBy(staffMembers.shopifyUserId);
    const readOnly: Record<string, ReturnType<typeof perms>> = {};
    for (const sub of ["9400", "9410", "9420", "9430", "9499"]) {
      const actor = await resolveShopifyActorReadOnly(env.handle.db, sub, owners);
      expect(actor.id).toBe(`shopify:${sub}`);
      readOnly[sub] = perms(actor);
    }
    // Лише читання: жодного нового рядка (9499 не зареєстровано) і last_seen_at не змінено.
    expect(await env.handle.db.select().from(staffMembers).orderBy(staffMembers.shopifyUserId)).toEqual(before);
    // Ті самі права, що в реєструючого resolveShopifyActor (той вставляє 9499 і оновлює last_seen_at).
    for (const sub of ["9400", "9410", "9420", "9430", "9499"]) {
      expect(perms(await resolveShopifyActor(env.handle.db, sub, owners)), sub).toEqual(readOnly[sub]);
    }
    const [registered] = await env.handle.db.select().from(staffMembers).where(eq(staffMembers.shopifyUserId, "9499"));
    expect(registered?.lastSeenAt).toBeInstanceOf(Date);
    expect(readOnly["9420"]!.permissions).toEqual([]);
    expect(readOnly["9430"]!.role).toBe("owner");
    // Збережений актор масової операції — той самий результат (без реєстрації).
    expect(perms((await resolveStoredActor(env.handle.db, "shopify:9410", { mode: "production", ownerIds: owners }))!)).toEqual(readOnly["9410"]);
  });
});
