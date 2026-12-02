/**
 * Етап 7 (S7-1): персональні дані й розмір відповідей (D2, docs/stage7-design.md §2, §8):
 * - 500 вигаданих покупців (імена, email, телефони, адреси, міста, індекси, примітки; номери накладних і трек-номери;
 *   пропозиції-значення в проблемах) + демо-дані; КОЖЕН інструмент даних у кількох режимах від імені власника (найширший
 *   доступ) — жодне з цих значень не з'являється в жодному рядковому значенні відповіді; жодного ключа, схожого на ПД;
 * - найгірший розмір кожної відповіді ≤ 8 000 символів (500 замовлень, довгі назви товарів, багато проблем);
 * - рядки журналу — без ПД, без сум і без сирого входу;
 * - fitToBudget вкорочує лише списки з ознакою truncated / приклади і ніколи не змінює числа.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { commandJournal, orders } from "~/db/schema";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { SIDEKICK_BUDGETS } from "~/modules/commands/limits";
import { executeCommand } from "~/modules/commands/dispatch.server";
import { fitToBudget, jsonChars, piiKeyViolations } from "~/modules/commands/projections/budget";
import { createTestEnv, type TestEnv } from "../../helpers";
import { OWNER, piiNeedles, SCAN_INPUTS, seedFictionalOrders, STAFF, stringValues, type FictionalCustomer } from "./helpers";

const N = 500;
let env: TestEnv;
let customers: FictionalCustomer[];
let needles: string[];
const outputs: Array<{ label: string; output: unknown; chars: number }> = [];

beforeAll(async () => {
  env = await createTestEnv();
  // Демо-замовлення перевіряються (проблеми й пропозиції з ПД демо-покупців), потім — 500 вигаданих.
  for (const o of await env.handle.db.select({ id: orders.id }).from(orders).where(inArray(orders.status, ["paid", "awaiting_review", "needs_correction"]))) {
    await validateOrderById(env.ctx(OWNER), o.id, "manual");
  }
  customers = await seedFictionalOrders(env.handle.db, N, new Date());
  needles = piiNeedles(customers);
  for (const actor of [OWNER, STAFF]) {
    for (const { name, input } of SCAN_INPUTS) {
      const r = await executeCommand(env.ctx(actor), { channel: "sidekick", name, input });
      if (actor === OWNER) expect(r.ok ? "ok" : r.code, `${name} ${JSON.stringify(input)}`).toBe("ok");
      if (r.ok) outputs.push({ label: `${actor.role} ${name} ${JSON.stringify(input)}`, output: r.output, chars: r.chars });
    }
  }
}, 600_000);
afterAll(async () => {
  await env.close();
});

describe("PII scan (500 fictional customers)", () => {
  it("seeded fixtures really contain the needles (scan is not vacuous)", () => {
    expect(customers).toHaveLength(N);
    expect(needles.length).toBeGreaterThan(N * 8);
    expect(outputs.length).toBeGreaterThanOrEqual(SCAN_INPUTS.length);
  });

  it("no customer name, email, phone, address, city, postal code or note appears in any tool response", () => {
    const leaks: string[] = [];
    for (const o of outputs) {
      const values = stringValues(o.output);
      for (const v of values) {
        for (const n of needles) if (v.includes(n)) leaks.push(`${o.label}: …${n}…`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it("no waybill or tracking numbers, no demo-seed customer data", () => {
    const forbidden = [/20450\d{9}/, /TRK\d+FICT/, /OT-FICT-/, /Hoffmann|Musterstra|Nowak|Lyon|Berlin|example\.(com|org)/];
    for (const o of outputs) {
      const text = stringValues(o.output).join("\n");
      for (const re of forbidden) expect(re.test(text), `${o.label} matches ${re}`).toBe(false);
    }
  });

  it("no PII-like keys anywhere (except the fixed resource-link `name`)", () => {
    for (const o of outputs) expect(piiKeyViolations(o.output), o.label).toEqual([]);
  });

  it("journal rows carry no PII, amounts or raw input", async () => {
    const rows = await env.handle.db.select().from(commandJournal);
    expect(rows.length).toBeGreaterThanOrEqual(SCAN_INPUTS.length * 2);
    const text = JSON.stringify(rows);
    for (const n of needles.slice(0, 200)) expect(text.includes(n), n).toBe(false);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(["actorId", "actorRole", "at", "channel", "durationMs", "id", "inputSha256", "operationId", "outcome", "responseChars", "tool"]);
      expect(row.tool).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    }
    // Вхід «thisYear»/«1001» не зберігається — лише відбиток.
    expect(text).not.toMatch(/thisYear|"1001"|адреса індекс/);
  });
});

describe("response size budget (8 000 chars, worst case with 500 orders)", () => {
  it("every response fits", () => {
    const report = outputs.map((o) => `${o.chars}\t${o.label}`).sort((a, b) => Number(b.split("\t")[0]) - Number(a.split("\t")[0]));
    process.stderr.write(`SIZE top-5:\n${report.slice(0, 5).join("\n")}\n`);
    for (const o of outputs) {
      expect(o.chars, o.label).toBeLessThanOrEqual(SIDEKICK_BUDGETS.responseMaxChars);
      expect(jsonChars(o.output), o.label).toBe(o.chars);
    }
  });

  it("lists are capped and say so (truncated + total), titles ≤ 80", () => {
    const find = outputs.find((o) => o.label.startsWith("owner ot_orders_find {}"))!.output as { total: number; returned: number; truncated: boolean; orders: unknown[] };
    expect(find.total).toBeGreaterThan(N);
    expect(find.orders).toHaveLength(20);
    expect(find.truncated).toBe(true);
    for (const o of outputs) {
      for (const v of stringValues(o.output)) if (!v.startsWith("app:") && !v.startsWith("gid:")) expect([...v].length, o.label).toBeLessThanOrEqual(600);
    }
    const status = outputs.find((o) => o.label.includes('ot_order_status {"orderNumber":"#9001"}'))!.output as { items: Array<{ title: string; variant: string | null }> };
    expect(status.items[0]!.title.length).toBeLessThanOrEqual(80);
    expect(status.items[0]!.title.endsWith("…")).toBe(true);
  });
});

describe("fitToBudget", () => {
  it("trims only truncatable lists, sets truncated/returned, never changes numbers", () => {
    const big = { total: 999, returned: 50, truncated: false, orders: Array.from({ length: 50 }, (_, i) => ({ n: i, pad: "x".repeat(200) })), results: [] };
    const fit = fitToBudget(big, 2_000)!;
    expect(fit.trimmed).toBe(true);
    expect(fit.chars).toBeLessThanOrEqual(2_000);
    const out = fit.output as typeof big;
    expect(out.truncated).toBe(true);
    expect(out.total).toBe(999);
    expect(out.returned).toBe(out.orders.length);
    expect(out.orders.every((o, i) => o.n === i)).toBe(true);
    expect(big.orders).toHaveLength(50);
  });

  it("returns null (too_large) when nothing may be trimmed", () => {
    const rows = { result: { rows: Array.from({ length: 50 }, () => ({ value: "1.00", pad: "x".repeat(300) })) }, results: [] };
    expect(fitToBudget(rows, 2_000)).toBeNull();
    expect(fitToBudget({ a: 1 }, 2_000)).toEqual({ output: { a: 1 }, chars: 7, trimmed: false });
  });

  it("never trims the `results` links (even next to `truncated`): data lists go first, links alone → too_large", () => {
    const link = (i: number) => ({ url: `app://app/orders?page=${i}&pad=${"y".repeat(400)}` });
    const mixed = { total: 99, truncated: false, orders: Array.from({ length: 20 }, (_, i) => ({ n: i, pad: "x".repeat(100) })), results: [link(1), link(2), link(3)] };
    const fit = fitToBudget(mixed, 2_000)!;
    expect(fit).not.toBeNull();
    const out = fit.output as typeof mixed;
    expect(out.results).toEqual(mixed.results);
    expect(out.orders.length).toBeLessThan(20);
    expect(out.truncated).toBe(true);
    // Лише посилання не вміщаються — їх не вкорочуємо (і не ставимо truncated): too_large.
    const linksOnly = { total: 0, truncated: false, orders: [], results: [link(1), link(2), link(3), link(4)] };
    expect(fitToBudget(linksOnly, 1_000)).toBeNull();
  });
});
