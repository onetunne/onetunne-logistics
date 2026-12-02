import { describe, expect, it } from "vitest";
import { sequential } from "~/lib/sequential";

describe("sequential (one pg client per transaction — no concurrent queries)", () => {
  it("starts each step only after the previous one settled and keeps the tuple order", async () => {
    const log: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const step = (name: string, ms: number) => async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      log.push(`start:${name}`);
      await new Promise((r) => setTimeout(r, ms));
      log.push(`end:${name}`);
      running--;
      return name;
    };
    const [a, b, c] = await sequential([step("a", 15), step("b", 1), () => 42]);
    expect([a, b, c]).toEqual(["a", "b", 42]);
    expect(maxRunning).toBe(1);
    expect(log).toEqual(["start:a", "end:a", "start:b", "end:b"]);
  });

  it("stops at the first failure and does not start later steps", async () => {
    let started = false;
    await expect(
      sequential([
        async () => {
          throw new Error("boom");
        },
        async () => {
          started = true;
          return 1;
        },
      ]),
    ).rejects.toThrow("boom");
    expect(started).toBe(false);
  });
});
