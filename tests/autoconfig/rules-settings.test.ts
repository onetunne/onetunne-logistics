import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { countryRules, countryRulesHistory, fxRates, issues, orders, settingsHistory } from "~/db/schema";
import { seedReferenceData } from "~/db/seed/seed.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import type { AutoRule, AutoRuleMemory } from "~/modules/autoconfig/engine.server";
import { clearedByPerson, countryRulesRule, currencyRatesRule, TRACKING_LINK_TEMPLATE, trackingLinkRule } from "~/modules/autoconfig/rules-settings.server";
import { getCountryRule, updateCountryRule } from "~/modules/country-rules/country-rules.server";
import { isChangedFromDefault, needsVerification, pickRuleValue } from "~/modules/country-rules/schema";
import { addDays, businessDate } from "~/lib/periods";
import { loadFinanceSettings, saveFinanceSettings } from "~/modules/finance/core/settings.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { writeAppState } from "~/modules/settings/app-state.server";
import type { AllSettings, SettingsKey } from "~/modules/settings/schema";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { DEFAULT_COUNTRY_RULES } from "~/modules/validation";
import { PREVIOUS_DEFAULT_RULES } from "~/modules/validation/default-country-rules";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";

/** Правила автоматичного заповнення розділів налаштувань: порожнє → заповнене; рішення власника не змінюється. */
describe("автоматичне заповнення: налаштування", () => {
  let env: TestEnv;
  /** Робочий режим від імені системи — як у фоновому завданні. */
  const svc = (): ServiceContext => ({ ...env.ctx(SYSTEM_ACTOR), mode: "production" });
  const owner = (): ServiceContext => ({ ...env.ctx(OWNER), mode: "production" });
  const memoryOf = (tokens: Set<string>): AutoRuleMemory => ({ has: (t) => tokens.has(t), add: (...l) => l.forEach((t) => tokens.add(t)) });
  const run = (rule: AutoRule, tokens = new Set<string>()) => rule({ svc: svc(), memory: memoryOf(tokens), shop: "a.myshopify.com", admin: null });
  const save = async <K extends SettingsKey>(key: K, patch: Partial<AllSettings[K]>) => {
    const { values, versions } = await loadSettings(env.handle.db);
    const r = await updateSetting(env.handle.db, OWNER, key, { ...values[key], ...patch }, versions[key]);
    expect(r.ok).toBe(true);
  };

  beforeAll(async () => {
    env = await createTestEnv();
  });
  afterAll(() => env.close());

  describe("посилання відстеження", () => {
    const template = async () => (await loadSettings(env.handle.db)).values.tracking.trackingUrlTemplate;
    beforeEach(async () => {
      await env.handle.db.delete(settingsHistory).where(eq(settingsHistory.key, "tracking"));
      await env.handle.db.execute(sql`update settings set value = value || '{"trackingUrlTemplate":""}'::jsonb where key = 'tracking'`);
    });

    it("порожнє поле заповнюється один раз; інші поля розділу лишаються", async () => {
      await save("tracking", { intervalMinutes: 45 });
      const tokens = new Set<string>();
      expect(await run(trackingLinkRule, tokens)).toEqual({ state: "applied" });
      expect(await template()).toBe(TRACKING_LINK_TEMPLATE);
      expect((await loadSettings(env.handle.db)).values.tracking.intervalMinutes).toBe(45);
      const [last] = await env.handle.db
        .select()
        .from(settingsHistory)
        .where(eq(settingsHistory.key, "tracking"))
        .orderBy(sql`version desc`)
        .limit(1);
      expect(last?.changedBy).toBe(SYSTEM_ACTOR.id);
      expect(await run(trackingLinkRule, tokens)).toEqual({ state: "done" });
      // Власник очистив — правило не повертає (і з пам'яттю, і без неї — за історією).
      await save("tracking", { trackingUrlTemplate: "" });
      expect(await run(trackingLinkRule, tokens)).toEqual({ state: "owner" });
      expect(await run(trackingLinkRule)).toEqual({ state: "owner" });
      expect(await template()).toBe("");
    });

    it("свій шаблон власника не змінюється", async () => {
      const own = "https://example.com/track?n={number}";
      await save("tracking", { trackingUrlTemplate: own });
      expect(await run(trackingLinkRule)).toEqual({ state: "done" });
      expect(await template()).toBe(own);
    });

    it("очищене людиною відрізняється від ніколи не заповненого", async () => {
      const filled = (v: { trackingUrlTemplate?: string }) => Boolean(v.trackingUrlTemplate);
      await save("tracking", { intervalMinutes: 30 });
      await save("tracking", { intervalMinutes: 60 });
      expect(await clearedByPerson(env.handle.db, "tracking", filled)).toBe(false);
      await save("tracking", { trackingUrlTemplate: "https://example.com/{number}" });
      await save("tracking", { trackingUrlTemplate: "" });
      expect(await clearedByPerson(env.handle.db, "tracking", filled)).toBe(true);
      expect(await clearedByPerson(env.handle.db, "tracking", filled, { filledBySystem: true })).toBe(false);
      await save("tracking", { trackingUrlTemplate: "https://example.com/{number}" });
      expect(await clearedByPerson(env.handle.db, "tracking", filled)).toBe(false);
    });
  });

  it("курси НБУ: вмикаються один раз; вимкнені власником — не вмикаються", async () => {
    const enabled = async () => (await loadFinanceSettings(env.handle.db)).fx.nbuEnabled;
    expect(await enabled()).toBe(false);
    const tokens = new Set<string>();
    expect(await run(currencyRatesRule, tokens)).toEqual({ state: "applied" });
    expect(await enabled()).toBe(true);
    // Увімкнено, але банк ще не відповів — «чекаємо», а не «готово»; застарілий курс — теж.
    expect(await run(currencyRatesRule, tokens)).toEqual({ state: "waiting" });
    const today = businessDate(new Date());
    const rate = (date: string) =>
      env.handle.db.insert(fxRates).values({ source: "nbu", currency: "EUR", effectiveDate: date, rate: "47.9354", ratePerUnit: "47.9354", fetchedAt: new Date() });
    await rate(addDays(today, -5));
    expect(await run(currencyRatesRule, tokens)).toEqual({ state: "waiting", params: { reason: "stale", date: addDays(today, -5) } });
    await rate(today);
    expect(await run(currencyRatesRule, tokens)).toEqual({ state: "done", params: { date: today } });
    const switchNbu = async (on: boolean) => {
      const fx = (await loadFinanceSettings(env.handle.db)).fx;
      expect((await saveFinanceSettings(owner(), { fx: { ...fx, nbuEnabled: on } }, {})).ok).toBe(true);
    };
    await switchNbu(false);
    expect(await run(currencyRatesRule, tokens)).toEqual({ state: "owner" });
    // Без пам'яті правила (інша база стану) рішення власника видно з історії.
    expect(await run(currencyRatesRule)).toEqual({ state: "owner" });
    expect(await enabled()).toBe(false);
    // Доручення власника новіше за його власні ранні зміни: вимкнене до першого заповнення вмикається.
    await env.handle.db.delete(settingsHistory).where(eq(settingsHistory.key, "finance"));
    await switchNbu(true);
    await switchNbu(false);
    expect(await run(currencyRatesRule)).toEqual({ state: "applied" });
  });

  describe("правила країн", () => {
    it("типові правила підтверджуються від імені системи, змінені власником — ні", async () => {
      const { db } = env.handle;
      await save("customs", { incoterm: "DDP" });
      const de = (await getCountryRule(db, "DE"))!;
      expect((await updateCountryRule(owner(), "DE", { ...pickRuleValue(de), postalCodeRequired: false }, de.version)).ok).toBe(true);
      const mine = (await getCountryRule(db, "DE"))!;
      // Відповіді довідника Nova Post: Австрія — платити може відправник, Угорщина — лише одержувач, для Чилі налаштування
      // немає, Польщі ще не питали.
      const at0 = new Date().toISOString();
      const ok = (active: boolean) => ({ status: "ok", active, min: null, max: null, at: at0 });
      const saveFees = (countries: Record<string, unknown>) =>
        writeAppState(db, { key: "state.nova_post_customs_fees", format: 1, shop: null }, { endpoint: "ua", countries }, { now: new Date(), actorId: SYSTEM_ACTOR.id });
      const answers = { AT: ok(true), HU: ok(false), CL: { status: "no_setting", at: at0 } };
      await saveFees(answers);

      const first = await run(countryRulesRule);
      expect(first.state).toBe("applied");
      // Країни, куди доставку вимкнено, змін не потребують; Німеччину змінив власник.
      expect(first.params?.countries).toBe(DEFAULT_COUNTRY_RULES.filter((r) => r.shippingEnabled).length - 1);
      expect(await getCountryRule(db, "DE")).toEqual(mine);
      const at = (await getCountryRule(db, "AT"))!;
      expect(needsVerification(at.notes)).toBe(false);
      // «Хто сплачує мито»: рішення власника про DDP у межах довідника; непідтверджене й закриті країни — «невідомо».
      expect(at.dutyPayer).toBe("company");
      const payer = async (code: string) => (await getCountryRule(db, code))!.dutyPayer;
      expect([await payer("HU"), await payer("CL"), await payer("RU"), await payer("PL")]).toEqual(["customer", "unknown", "unknown", "unknown"]);
      // Визначений платник — не «змінене» правило.
      expect(isChangedFromDefault(at)).toBe(false);
      const history = await db.select().from(countryRulesHistory).where(eq(countryRulesHistory.countryCode, "AT"));
      expect(history.every((h) => h.changedBy === SYSTEM_ACTOR.id)).toBe(true);
      // Повтор нічого не змінює.
      expect(await run(countryRulesRule)).toEqual({ state: "done" });
      // Довідник відповів про Польщу пізніше — платник з'являється сам, решта не змінюється.
      await saveFees({ ...answers, PL: ok(true) });
      expect(await run(countryRulesRule)).toEqual({ state: "applied", params: { countries: 1, orders: 0 } });
      expect([await payer("PL"), await payer("AT")]).toEqual(["company", "company"]);
    });

    it("замовлення, які чекали на правило країни, перевіряються повторно, щойно правило з'явилося", async () => {
      const { db } = env.handle;
      const id = await env.orderId("#1001");
      const openCodes = async () =>
        (await db.select({ code: issues.code }).from(issues).where(and(eq(issues.orderId, id), eq(issues.status, "open")))).map((r) => r.code);
      await db.update(orders).set({ status: "awaiting_review", shipCountryCode: "CY", shipPostalCode: "1010", shipProvince: null }).where(eq(orders.id, id));
      await db.delete(countryRulesHistory).where(inArray(countryRulesHistory.countryCode, ["CY"]));
      await db.delete(countryRules).where(eq(countryRules.countryCode, "CY"));
      await validateOrderById(owner(), id);
      expect(await openCodes()).toContain("COUNTRY_UNSUPPORTED");

      // Правила ще немає: замовлення не перевіряється даремно.
      expect((await run(countryRulesRule)).params?.orders ?? 0).toBe(0);
      await seedReferenceData(db); // старт оновленої версії додає країну
      // Нове замовлення тієї самої країни, яке ще ніхто не перевіряв, фонове завдання не чіпає.
      const fresh = await env.orderId("#1002");
      await db.update(orders).set({ status: "paid", shipCountryCode: "CY", lastValidatedAt: null }).where(eq(orders.id, fresh));
      const outcome = await run(countryRulesRule);
      expect((await db.select({ status: orders.status, at: orders.lastValidatedAt }).from(orders).where(eq(orders.id, fresh)))[0]).toEqual({ status: "paid", at: null });
      expect(outcome).toEqual({ state: "applied", params: { countries: 1, orders: 1 } });
      expect(await openCodes()).not.toContain("COUNTRY_UNSUPPORTED");
      expect(await run(countryRulesRule)).toEqual({ state: "done" });
    });

    it("виправлене типове правило: незмінений рядок бази оновлюється, змінений людиною — ні", async () => {
      const { db } = env.handle;
      const previous = PREVIOUS_DEFAULT_RULES.IE![0]!;
      const reset = async () => {
        await db.delete(countryRulesHistory).where(eq(countryRulesHistory.countryCode, "IE"));
        await db.update(countryRules).set({ ...previous, dutyPayer: "unknown", version: 1 }).where(eq(countryRules.countryCode, "IE"));
      };
      await reset();
      expect((await run(countryRulesRule)).state).toBe("applied");
      expect(await getCountryRule(db, "IE")).toMatchObject({ postalCodeRequired: true, provinceRequired: true, notes: null, version: 2 });
      const [last] = await db.select().from(countryRulesHistory).where(eq(countryRulesHistory.countryCode, "IE")).orderBy(sql`version desc`).limit(1);
      expect([last?.source, last?.changedBy]).toEqual(["update", SYSTEM_ACTOR.id]);
      expect(await run(countryRulesRule)).toEqual({ state: "done" });

      await reset();
      const ie = (await getCountryRule(db, "IE"))!;
      expect((await updateCountryRule(owner(), "IE", { ...pickRuleValue(ie), phoneRequired: false }, 1)).ok).toBe(true);
      expect(await run(countryRulesRule)).toEqual({ state: "done" });
      expect(await getCountryRule(db, "IE")).toMatchObject({ postalCodeRequired: false, provinceRequired: false, phoneRequired: false });
    });

    it("індекс із позначкою країни: замовлення перевіряється повторно; справді неправильний індекс — ні", async () => {
      const { db } = env.handle;
      const [id, wrong] = [await env.orderId("#1001"), await env.orderId("#1002")];
      const checkedAt = new Date("2026-12-01T00:00:00Z");
      const set = (orderId: string, country: string, zip: string) =>
        db.update(orders).set({ status: "needs_correction", shipCountryCode: country, shipPostalCode: zip, shipProvince: null, lastValidatedAt: checkedAt }).where(eq(orders.id, orderId));
      await set(id, "CZ", "CZ-110 00");
      await set(wrong, "HU", "99");
      await db.delete(issues).where(inArray(issues.orderId, [id, wrong]));
      for (const orderId of [id, wrong])
        await db.insert(issues).values({ orderId, code: "POSTAL_CODE_INVALID", severity: "error", status: "open", params: { example: "—" }, fingerprint: `test:postal:${orderId}` });
      const validatedAt = async (orderId: string) => (await db.select({ at: orders.lastValidatedAt, zip: orders.shipPostalCode }).from(orders).where(eq(orders.id, orderId)))[0]!;
      expect((await run(countryRulesRule)).params?.orders).toBeGreaterThanOrEqual(1);
      expect((await validatedAt(id)).zip).toBe("110 00");
      expect((await validatedAt(wrong)).at).toEqual(checkedAt);
      const open = await db.select({ id: issues.orderId }).from(issues).where(and(eq(issues.code, "POSTAL_CODE_INVALID"), eq(issues.status, "open"), inArray(issues.orderId, [id, wrong])));
      expect(open.map((o) => o.id)).toEqual([wrong]);
      expect(await run(countryRulesRule)).toEqual({ state: "done" });
    });

    it("замовлення, які вже не перевіряються, не дають вічного «заповнено»", async () => {
      const { db } = env.handle;
      const id = await env.orderId("#1001");
      await db.insert(issues).values({ orderId: id, code: "COUNTRY_UNSUPPORTED", severity: "error", status: "open", params: { country: "CY" }, fingerprint: "test:closed-order" });
      await db.update(orders).set({ status: "delivered" }).where(eq(orders.id, id));
      expect(await run(countryRulesRule)).toEqual({ state: "done" });
    });
  });
});
