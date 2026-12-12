import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { packagingMaterials, settingsHistory } from "~/db/schema";
import { ForbiddenError, makeActor } from "~/domain/permissions";
import { loadSettings } from "~/modules/settings/settings.server";
import { exportSettingsFile, importSettingsFile, parseSettingsFile, SETTINGS_FILE_MAX_BYTES } from "~/modules/settings/transfer.server";
import { loadHistory, parseSettingsTab } from "~/modules/settings/overview.server";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";

/** Імпорт / експорт налаштувань файлом: лише власник, часткові розділи, усе або нічого, ідемпотентно. */
let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(async () => {
  await env.close();
});

// Вигадані тестові значення (не дані власника).
const file = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    format: "onetunne-logistics-settings",
    version: 1,
    settings: {
      shipper: { companyName: "Test Co", city: "Testville", carrierBranch: "Branch 1", taxId: "12345678" },
      customs: { incoterm: "DDP", defaultMaterial: "steel" },
      novaPost: { deliveryType: "standard", payerContractNumber: "TEST-1", tariffConfirmation: { confirmedAt: "x", confirmedBy: "x", tariffCurrency: "UAH", payerContractNumber: "TEST-1", deliveryType: "standard" } },
      packaging: { volumetricDivisor: 4000 },
      warehouse: { boxFillPercent: 80, shopifyPush: "deltas" },
    },
    materials: [
      { code: "t-box-a", name: "Test box A", kind: "box", innerLengthMm: 440, innerWidthMm: 140, innerHeightMm: 70 },
      { code: "t-env-b", name: "Test mailer B", kind: "mailer", innerLengthMm: 225, innerWidthMm: 170, innerHeightMm: 10, unitCost: "9.99", costCurrency: "UAH" },
    ],
    ...over,
  });

describe("settings transfer", () => {
  it("refuses staff and non-owner roles", async () => {
    await expect(importSettingsFile(env.ctx(STAFF), file())).rejects.toBeInstanceOf(ForbiddenError);
    const manager = makeActor({ id: "m", displayName: "M", role: "staff", overrides: { grant: ["settings.manage", "warehouse.adjust"] } });
    await expect(importSettingsFile(env.ctx(manager), file())).rejects.toBeInstanceOf(ForbiddenError);
    await expect(exportSettingsFile(env.ctx(STAFF))).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("rejects wrong format, non-JSON and oversize files without writing", async () => {
    expect(parseSettingsFile("not json")).toMatchObject({ ok: false, issues: [{ code: "settings.transfer.issue.notJson" }] });
    expect(parseSettingsFile(JSON.stringify({ format: "other", version: 1 }))).toMatchObject({ ok: false });
    expect(parseSettingsFile("x".repeat(SETTINGS_FILE_MAX_BYTES + 1))).toMatchObject({ ok: false, issues: [{ code: "settings.transfer.issue.tooLarge" }] });
    expect(parseSettingsFile(JSON.stringify({ format: "onetunne-logistics-settings", version: 1, settings: { finance: {} } }))).toMatchObject({ ok: false });
  });

  it("validates everything first: one bad field → nothing changed", async () => {
    const before = await loadSettings(env.handle.db);
    const bad = JSON.stringify({
      format: "onetunne-logistics-settings",
      version: 1,
      settings: { shipper: { companyName: "Changed" }, packaging: { volumetricDivisor: 5 } },
      materials: [{ code: "t-bad", name: "Bad", kind: "box", innerLengthMm: 10 }],
    });
    const r = await importSettingsFile(env.ctx(OWNER), bad);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.issues.some((i) => i.where === "packaging" && i.field === "volumetricDivisor")).toBe(true);
      expect(r.issues.some((i) => i.where === "materials[0]")).toBe(true);
    }
    const after = await loadSettings(env.handle.db);
    expect(after.values.shipper).toEqual(before.values.shipper);
    expect(after.versions).toEqual(before.versions);
    expect(await env.handle.db.select().from(packagingMaterials).where(eq(packagingMaterials.code, "t-bad"))).toHaveLength(0);
  });

  it("imports partial sections, keeps other fields, ignores protected fields and costs", async () => {
    const before = await loadSettings(env.handle.db);
    const r = await importSettingsFile(env.ctx(OWNER), file());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changed.sort()).toEqual(["customs", "novaPost", "packaging", "shipper", "warehouse"]);
    expect(r.materialsCreated).toEqual(["t-box-a", "t-env-b"]);
    expect(r.ignoredFields).toEqual(expect.arrayContaining(["novaPost.tariffConfirmation", "warehouse.shopifyPush"]));
    const after = await loadSettings(env.handle.db);
    expect(after.values.shipper.companyName).toBe("Test Co");
    // Поля, яких немає у файлі, лишились як були.
    expect(after.values.shipper.phone).toBe(before.values.shipper.phone);
    expect(after.values.packaging.packages).toEqual(before.values.packaging.packages);
    expect(after.values.packaging.volumetricDivisor).toBe(4000);
    expect(after.values.warehouse.boxFillPercent).toBe(80);
    expect(after.values.warehouse.shopifyPush).toBe(before.values.warehouse.shopifyPush);
    expect(after.values.novaPost.tariffConfirmation).toEqual(before.values.novaPost.tariffConfirmation);
    expect(after.versions.shipper).toBe(before.versions.shipper + 1);
    const history = await env.handle.db.select().from(settingsHistory).where(eq(settingsHistory.key, "shipper"));
    expect(history.some((h) => h.version === after.versions.shipper)).toBe(true);
    const [env2] = await env.handle.db.select().from(packagingMaterials).where(eq(packagingMaterials.code, "t-env-b"));
    expect(env2).toMatchObject({ kind: "mailer", innerLengthMm: 225, innerWidthMm: 170, innerHeightMm: 10, unitCost: null });
  });

  it("is idempotent: the same file again changes nothing", async () => {
    const before = await loadSettings(env.handle.db);
    const r = await importSettingsFile(env.ctx(OWNER), file());
    expect(r).toMatchObject({ ok: true, changed: [], materialsCreated: [], materialsUpdated: [] });
    expect((await loadSettings(env.handle.db)).versions).toEqual(before.versions);
  });

  it("updates an existing box by code", async () => {
    const changed = JSON.parse(file()) as { materials: Array<Record<string, unknown>> };
    changed.materials[0]!.innerHeightMm = 80;
    const r = await importSettingsFile(env.ctx(OWNER), JSON.stringify(changed));
    expect(r).toMatchObject({ ok: true, materialsUpdated: ["t-box-a"], materialsUnchanged: ["t-env-b"] });
  });

  it("export round-trips: re-importing the exported file changes nothing", async () => {
    const text = await exportSettingsFile(env.ctx(OWNER));
    expect(text).not.toContain("tariffConfirmation");
    expect(text).not.toContain("unitCost");
    const before = await loadSettings(env.handle.db);
    const r = await importSettingsFile(env.ctx(OWNER), text);
    expect(r).toMatchObject({ ok: true, changed: [], materialsCreated: [], materialsUpdated: [] });
    expect((await loadSettings(env.handle.db)).versions).toEqual(before.versions);
  });

  it("history lists recent audit entries with filters, names only from staff", async () => {
    const all = await loadHistory(env.handle.db, OWNER, "all");
    expect(all.length).toBeGreaterThan(0);
    const settingsOnly = await loadHistory(env.handle.db, OWNER, "settings");
    expect(settingsOnly.every((e) => e.action.startsWith("settings.") || e.entityType === "settings")).toBe(true);
    expect(parseSettingsTab("nope")).toBe("store");
    expect(parseSettingsTab("history")).toBe("history");
  });
});
