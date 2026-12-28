import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { settings, settingsHistory } from "~/db/schema";
import { APP_STATE_KEYS, APP_STATE_MAX_CHARS, readAppState, writeAppState, type AppStateSlot } from "~/modules/settings/app-state.server";
import { ensureDefaultSettings, loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { exportSettingsFile } from "~/modules/settings/transfer.server";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";

/**
 * Службовий стан (state.*) у таблиці settings: переживає перезавантаження, не змішується з налаштуваннями й не
 * потрапляє в їх експорт; інша версія форми або інший магазин — стану немає.
 */
const NOW = new Date("2026-12-28T10:00:00Z");
const slot: AppStateSlot = { key: "state.autoconfig", format: 1, shop: "a.myshopify.com" };

describe("службовий стан застосунку", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    await ensureDefaultSettings(env.handle.db);
  });
  afterAll(() => env.close());
  beforeEach(async () => {
    for (const key of APP_STATE_KEYS) await env.handle.db.delete(settings).where(eq(settings.key, key));
  });

  it("зберігає й повертає останнє значення з часом запису", async () => {
    const { db } = env.handle;
    expect(await readAppState(db, slot)).toBeNull();
    expect(await writeAppState(db, slot, { a: 1 }, { now: NOW, actorId: "system" })).toBe(true);
    expect(await writeAppState(db, slot, { a: 2, list: ["x"] }, { now: new Date(NOW.getTime() + 60_000), actorId: OWNER.id })).toBe(true);
    const saved = await readAppState<{ a: number; list: string[] }>(db, slot);
    expect(saved?.data).toEqual({ a: 2, list: ["x"] });
    expect(saved?.savedAt.toISOString()).toBe("2026-12-28T10:01:00.000Z");
    const [row] = await db.select().from(settings).where(eq(settings.key, slot.key));
    expect(row).toMatchObject({ version: 2, updatedBy: OWNER.id });
  });

  it("інша версія форми, інший магазин або пошкоджений запис — стану немає", async () => {
    const { db } = env.handle;
    await writeAppState(db, slot, { a: 1 }, { now: NOW, actorId: "system" });
    expect(await readAppState(db, { ...slot, format: 2 })).toBeNull();
    expect(await readAppState(db, { ...slot, shop: "b.myshopify.com" })).toBeNull();
    expect(await readAppState(db, { ...slot, shop: null })).toBeNull();
    await db.update(settings).set({ value: ["not", "an", "envelope"] }).where(eq(settings.key, slot.key));
    expect(await readAppState(db, slot)).toBeNull();
  });

  it("завеликий стан не зберігається, попередній лишається", async () => {
    const { db } = env.handle;
    await writeAppState(db, slot, { a: 1 }, { now: NOW, actorId: "system" });
    expect(await writeAppState(db, slot, { big: "x".repeat(APP_STATE_MAX_CHARS) }, { now: NOW, actorId: "system" })).toBe(false);
    expect((await readAppState<{ a: number }>(db, slot))?.data).toEqual({ a: 1 });
  });

  it("не заважає налаштуванням: немає в loadSettings, експорті та історії", async () => {
    const { db } = env.handle;
    await writeAppState(db, slot, { marker: "STATE-MARKER" }, { now: NOW, actorId: "system" });
    const { values, versions } = await loadSettings(db);
    expect(Object.keys(values)).not.toContain(slot.key);
    expect((await updateSetting(db, OWNER, "tracking", { ...values.tracking, intervalMinutes: 90 }, versions.tracking)).ok).toBe(true);
    expect((await readAppState<{ marker: string }>(db, slot))?.data.marker).toBe("STATE-MARKER");
    expect(await exportSettingsFile(env.ctx(OWNER))).not.toContain("STATE-MARKER");
    expect(await db.select().from(settingsHistory).where(eq(settingsHistory.key, slot.key))).toHaveLength(0);
  });
});
