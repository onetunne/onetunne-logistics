/**
 * Етап 8 (S8-1A): «насос» демо (docs/stage8-design.md §11) — кроки з реєстру викликаються колами, доки є робота, у межах
 * maxSteps (≤ PUMP_MAX_STEPS); у робочому режимі — нічого; збій кроку не зупиняє інші. Без бази (кроки — вигадані).
 */
import { afterEach, describe, expect, it } from "vitest";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { PUMP_MAX_STEPS, pumpMessenger } from "~/modules/messenger/pump.server";
import {
  getAction,
  getScreen,
  listPumpSteps,
  registerAction,
  registerPumpStep,
  registerScreen,
  unregisterPumpStep,
} from "~/modules/messenger/registry";
import { registerBuiltinScreens } from "~/modules/messenger/screens/index.server";
import type { AppMode } from "~/server/types";
import { RecordingTransport } from "./helpers";

const deps = (mode: AppMode) => ({
  ctx: { mode, db: {} as never, actor: SYSTEM_ACTOR, carriers: {} as never, shopify: {} as never, now: () => new Date() },
  transport: new RecordingTransport(),
  ownerIds: new Set<string>(),
});

describe("messenger demo pump", () => {
  afterEach(() => {
    unregisterPumpStep("test.work");
    unregisterPumpStep("test.fail");
  });

  it("runs the registered steps in rounds until no work is left, within maxSteps; production does nothing; a failing step is skipped", async () => {
    registerBuiltinScreens();
    for (const { name } of listPumpSteps()) unregisterPumpStep(name); // лише кроки цього тесту
    let left = 3;
    const calls: string[] = [];
    registerPumpStep("test.work", async () => {
      calls.push("work");
      if (left > 0) {
        left--;
        return 1;
      }
      return 0;
    });
    registerPumpStep("test.fail", async () => {
      calls.push("fail");
      throw new Error("step failure (test)");
    });

    expect(await pumpMessenger(deps("production"), { maxSteps: 10 })).toEqual({ steps: 0, done: 0 });
    expect(calls).toEqual([]);

    // Кола: [1, збій] ×3, потім [0, збій] → зупинка.
    expect(await pumpMessenger(deps("demo"), { maxSteps: 50 })).toEqual({ steps: 8, done: 3 });
    expect(calls.filter((c) => c === "fail")).toHaveLength(4);

    left = 100;
    expect(await pumpMessenger(deps("demo"), { maxSteps: 5 })).toEqual({ steps: 5, done: 3 });
    expect((await pumpMessenger(deps("demo"), { maxSteps: 10_000 })).steps).toBeLessThanOrEqual(PUMP_MAX_STEPS);
    expect(await pumpMessenger(deps("demo"), { maxSteps: 0 })).toEqual({ steps: 0, done: 0 });
  });

  it("step names are validated and a second step under the same name is refused", () => {
    expect(() => registerPumpStep("Bad Name", async () => 0)).toThrow();
    const step = async () => 0;
    registerPumpStep("test.work", step);
    registerPumpStep("test.work", step); // той самий об'єкт — без помилки
    expect(() => registerPumpStep("test.work", async () => 0)).toThrow(/already registered/);
  });
});

describe("messenger registry", () => {
  it("core screens and the logout action are registered once; namespaces are unique, «cf» is reserved, names are validated", () => {
    registerBuiltinScreens();
    registerBuiltinScreens(); // повторний виклик нічого не робить
    for (const ns of ["m", "h", "cfg"]) expect(getScreen(ns), ns).toBeDefined();
    expect(getAction("link.logout")).toMatchObject({ permissions: [], async: false });
    const screen = { ns: "zr", requiredAny: [], verbs: {} };
    registerScreen(screen);
    registerScreen(screen); // той самий об'єкт — без помилки
    expect(() => registerScreen({ ...screen })).toThrow(/already registered/);
    expect(() => registerScreen({ ...screen, ns: "cf" })).toThrow(/reserved/);
    for (const ns of ["", "ABC", "toolong", "a1"]) expect(() => registerScreen({ ...screen, ns }), ns).toThrow(/invalid/);
    const action = { name: "test.reg", permissions: [], async: false, parse: () => ({}), execute: async () => ({ html: "", outcome: "ok" as const, code: "ok" }) };
    registerAction(action);
    expect(() => registerAction({ ...action })).toThrow(/already registered/);
    for (const name of ["Test", "1abc", "a b", "x".repeat(65)]) expect(() => registerAction({ ...action, name }), name).toThrow(/invalid/);
  });
});
