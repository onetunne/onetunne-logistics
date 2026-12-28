import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { jobs, settings } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { dueAutoRules, loadAutoConfigState, runAutoConfigRules, type AutoConfigState, type AutoRule, type AutoRuleSet } from "~/modules/autoconfig/engine.server";
import { AUTOCONFIG_INTERVAL_MS, AUTOCONFIG_JOB, AUTOCONFIG_RETRY_MS } from "~/modules/autoconfig/jobs";
import { createAutoConfigJobHandlers, requestAutoConfig, scheduleAutoConfig, scheduleAutoConfigStart } from "~/modules/autoconfig/jobs.server";
import { AUTO_CHANGES_LIMIT, AUTO_RULES, type AutoRuleId } from "~/modules/autoconfig/types";
import type { JobRow } from "~/modules/jobs/queue.server";
import type { ServiceContext } from "~/server/types";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../helpers";

/** Рушій автоматичного заповнення: ізоляція правил, пам'ять між запусками, перелік змін, збереження після кожного правила. */
const done: AutoRule = async () => ({ state: "done" });
const rulesWith = (over: Partial<Record<AutoRuleId, AutoRule>>): AutoRuleSet =>
  Object.fromEntries(AUTO_RULES.map((id) => [id, over[id] ?? done])) as unknown as AutoRuleSet;
const START = Date.parse("2026-12-28T10:00:00Z");

describe("автоматичне заповнення: рушій", () => {
  let env: TestEnv;
  let clock = 0;
  const ctx = (): ServiceContext => ({ ...env.ctx(SYSTEM_ACTOR), now: () => new Date(START + 1000 * clock++) });
  const at = (ms: number): ServiceContext => ({ ...env.ctx(SYSTEM_ACTOR), now: () => new Date(START + ms) });
  const run = async (c: ServiceContext, rules: AutoRuleSet, opts?: Parameters<typeof runAutoConfigRules>[2]): Promise<AutoConfigState> => {
    const state = await runAutoConfigRules(c, rules, opts);
    if (!state) throw new Error("прохід не виконано");
    return state;
  };
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  });
  afterAll(() => env.close());
  beforeEach(async () => {
    clock = 0;
    await env.handle.db.delete(settings).where(eq(settings.key, "state.autoconfig"));
    await env.handle.db.delete(jobs).where(eq(jobs.type, AUTOCONFIG_JOB.run));
  });

  it("усі правила виконуються по черзі; збій одного не зупиняє інших", async () => {
    const order: string[] = [];
    const track = (id: AutoRuleId, rule: AutoRule): AutoRule => (c) => (order.push(id), rule(c));
    const state = await run(
      ctx(),
      rulesWith(
        Object.fromEntries(
          AUTO_RULES.map((id, i) => [id, track(id, i === 1 ? async () => Promise.reject(new Error("секретний текст")) : async () => ({ state: "applied", params: { count: i } }))]),
        ),
      ),
    );
    expect(order).toEqual([...AUTO_RULES]);
    expect(state.results.map((r) => r.state)).toEqual(AUTO_RULES.map((_, i) => (i === 1 ? "failed" : "applied")));
    expect(JSON.stringify(state)).not.toContain("секретний");
    expect(await loadAutoConfigState(ctx())).toEqual(state);
  });

  it("пам'ять правила зберігається між запусками й не доступна іншим правилам", async () => {
    const first = AUTO_RULES[0];
    const second = AUTO_RULES[1];
    await run(ctx(), rulesWith({ [first]: async ({ memory }) => (memory.add("a", "b"), { state: "applied", params: { count: 2 } }) }));
    const seen: boolean[] = [];
    const state = await run(
      ctx(),
      rulesWith({
        [first]: async ({ memory }) => (seen.push(memory.has("a"), memory.has("c")), { state: "owner" }),
        [second]: async ({ memory }) => (seen.push(memory.has("a")), { state: "done" }),
      }),
    );
    expect(seen).toEqual([true, false, false]);
    expect(state.memory[first]).toEqual(["a", "b"]);
    // Зміни першого запуску лишаються в переліку, хоча тепер правило нічого не заповнює.
    expect(state.changes).toHaveLength(1);
    expect(state.changes[0]).toMatchObject({ rule: first, params: { count: 2 } });
  });

  it("процес зупинено посеред проходу: заповнене лишається в пам'яті, а після старту виконується решта правил", async () => {
    const [first, second] = AUTO_RULES;
    const killed = new Proxy(rulesWith({ [first]: async ({ memory }) => (memory.add("filled"), { state: "applied" }) }), {
      get: (t, k) => {
        if (k === second) throw new Error("killed");
        return Reflect.get(t, k) as AutoRule;
      },
    });
    await expect(runAutoConfigRules(ctx(), killed, { build: "aaa" })).rejects.toThrow("killed");
    const state = await loadAutoConfigState(ctx());
    expect(state?.memory[first]).toEqual(["filled"]);
    // Прохід не завершено: версія не «виконана», а черга — за рештою правил (перше щойно виконано).
    expect(state?.build).toBeNull();
    expect(dueAutoRules(state, new Date(START + 60_000), "aaa")).toEqual(AUTO_RULES.slice(1));
    const next = await run(ctx(), rulesWith({}), { build: "aaa", only: AUTO_RULES.slice(1) });
    expect(next.build).toBe("aaa");
  });

  it("час правила: одразу після оновлення, раз на добу після успіху, з паузою, що зростає, після невдачі", async () => {
    const [first, second] = AUTO_RULES;
    const waiting = rulesWith({ [first]: async () => ({ state: "waiting" }) });
    expect(dueAutoRules(null, new Date(START), "aaa")).toEqual([...AUTO_RULES]);
    let state = await run(at(0), waiting, { build: "aaa" });
    expect(state.results.find((r) => r.id === first)?.misses).toBe(1);
    expect(dueAutoRules(state, new Date(START), "bbb")).toEqual([...AUTO_RULES]);
    expect(dueAutoRules(state, new Date(START + AUTOCONFIG_RETRY_MS[0]! / 2), "aaa")).toEqual([]);
    expect(dueAutoRules(state, new Date(START + AUTOCONFIG_RETRY_MS[0]!), "aaa")).toEqual([first]);
    // Друга невдача поспіль — довша пауза; успіх скидає лічильник.
    state = await run(at(AUTOCONFIG_RETRY_MS[0]!), waiting, { build: "aaa", only: [first] });
    expect(state.results.find((r) => r.id === first)?.misses).toBe(2);
    expect(dueAutoRules(state, new Date(START + 2 * AUTOCONFIG_RETRY_MS[0]!), "aaa")).toEqual([]);
    state = await run(at(AUTOCONFIG_RETRY_MS[1]!), rulesWith({}), { build: "aaa", only: [first] });
    expect(state.results.find((r) => r.id === first)?.misses).toBeUndefined();
    expect(state.results.find((r) => r.id === second)?.at).toBe(new Date(START).toISOString());
    expect(dueAutoRules(state, new Date(START + AUTOCONFIG_INTERVAL_MS), "aaa")).toEqual(AUTO_RULES.slice(1));
  });

  it("перелік змін обмежено, найновіші — перші", async () => {
    const first = AUTO_RULES[0];
    let n = 0;
    for (let i = 0; i < AUTO_CHANGES_LIMIT + 3; i++) await run(ctx(), rulesWith({ [first]: async () => ({ state: "applied", params: { n: n++ } }) }));
    const state = await loadAutoConfigState(ctx());
    expect(state?.changes).toHaveLength(AUTO_CHANGES_LIMIT);
    expect(state?.changes[0]?.params.n).toBe(AUTO_CHANGES_LIMIT + 2);
  });

  it("робочий режим без прив'язаного магазину: нічого не виконується й не зберігається", async () => {
    let calls = 0;
    const count: AutoRule = async () => (calls++, { state: "applied" });
    const production: ServiceContext = { ...ctx(), mode: "production" };
    expect(await runAutoConfigRules(production, rulesWith({ [AUTO_RULES[0]]: count }))).toBeNull();
    expect(calls).toBe(0);
    expect(await env.handle.db.select().from(settings).where(eq(settings.key, "state.autoconfig"))).toHaveLength(0);
  });

  describe("фонове завдання", () => {
    const queued = () => env.handle.db.select({ key: jobs.dedupeKey, runAt: jobs.runAt, payload: jobs.payload }).from(jobs).where(and(eq(jobs.type, AUTOCONFIG_JOB.run), eq(jobs.status, "queued")));
    const job = (payload: Record<string, unknown>) => ({ payload }) as unknown as JobRow;

    it("запуск після старту має власний ключ: щогодинна ланка в черзі його не поглинає", async () => {
      const now = new Date(START);
      expect(await scheduleAutoConfig(env.handle.db, { now })).toBe(true);
      expect(await scheduleAutoConfig(env.handle.db, { now })).toBe(false);
      expect(await scheduleAutoConfigStart(env.handle.db, { now })).toBe(true);
      expect(await scheduleAutoConfigStart(env.handle.db, { now })).toBe(false);
      const rows = await queued();
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.key?.endsWith(":start"))?.runAt.getTime()).toBe(START + 90_000);
    });

    it("обробник ставить наступну ланку й виконує лише правила, яким час; кнопка власника — усі", async () => {
      const seen: string[] = [];
      const rules = Object.fromEntries(AUTO_RULES.map((id) => [id, (async () => (seen.push(id), { state: "done" })) as AutoRule])) as unknown as AutoRuleSet;
      const handler = createAutoConfigJobHandlers({ db: env.handle.db, serviceContext: () => env.ctx(OWNER), build: "aaa", rules })[AUTOCONFIG_JOB.run]!;
      await handler.run(job({}));
      expect(seen).toEqual([...AUTO_RULES]);
      expect(await queued()).toHaveLength(1);
      await handler.run(job({}));
      expect(seen).toHaveLength(AUTO_RULES.length);
      await handler.run(job({ force: true }));
      expect(seen).toHaveLength(2 * AUTO_RULES.length);
    });

    it("кнопка «Перевірити ще раз»: лише власник; у демо — без завдання", async () => {
      await expect(requestAutoConfig({ ...env.ctx(STAFF), mode: "production" })).rejects.toThrow();
      expect(await requestAutoConfig({ ...env.ctx(OWNER), mode: "demo" })).toBe(false);
      expect(await requestAutoConfig({ ...env.ctx(OWNER), mode: "production" })).toBe(true);
      expect(await requestAutoConfig({ ...env.ctx(OWNER), mode: "production" })).toBe(false);
      expect((await queued()).map((r) => r.payload)).toEqual([{ force: true }]);
    });
  });
});
