/**
 * Етап 7 (S7-1): журнал команд (docs/stage7-design.md §9, D5):
 * - канонічний JSON (ключі за абеткою рекурсивно, масиви як є, без пробілів) і SHA-256 — однаковий відбиток для
 *   однакового входу з іншим порядком ключів; тіла немає — null;
 * - назва інструмента — лише точна назва каталогу, інакше `unknown` (сирий текст не зберігається);
 * - відповідність кодів помилок результатам журналу;
 * - збій запису журналу не зриває відповідь (лише лог);
 * - очищення: рядки старші за 180 днів видаляються, новіші лишаються.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commandJournal } from "~/db/schema";
import type { DbOrTx } from "~/db/client.server";
import {
  canonicalJson,
  countCommandJournal,
  inputSha256,
  journalOutcomeFor,
  journalRow,
  journalToolName,
  purgeCommandJournal,
  writeCommandJournal,
} from "~/modules/commands/journal.server";
import { JOURNAL_RETENTION_DAYS } from "~/modules/commands/limits";
import { JOURNAL_OUTCOMES, TOOL_ERROR_CODES } from "~/modules/commands/types";
import { createTestEnv, OWNER, type TestEnv } from "../../helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv({ seed: false });
});
afterAll(async () => {
  await env.close();
});

describe("canonical input digest", () => {
  it("sorts keys recursively, keeps array order, no whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: "x" } })).toBe('{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}');
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
    const a = inputSha256({ period: "thisMonth", currency: "EUR" });
    const b = inputSha256({ currency: "EUR", period: "thisMonth" });
    expect(a).toBe(b);
    expect(a).toBe(createHash("sha256").update('{"currency":"EUR","period":"thisMonth"}').digest("hex"));
    expect(inputSha256(undefined)).toBeNull();
    expect(inputSha256({ period: "lastMonth" })).not.toBe(a);
  });
});

describe("journal row", () => {
  it("tool name is the exact catalog name or 'unknown'", () => {
    expect(journalToolName("ot_orders_find")).toBe("ot_orders_find");
    for (const raw of ["OT_ORDERS_FIND", "ot_orders_find ", "find_orders", "create_waybill", "", null, "x".repeat(70)]) expect(journalToolName(raw)).toBe("unknown");
  });

  it("every tool error code maps to a journal outcome", () => {
    for (const code of TOOL_ERROR_CODES) expect(JOURNAL_OUTCOMES).toContain(journalOutcomeFor(code));
    expect(journalOutcomeFor("ok")).toBe("ok");
    expect(journalOutcomeFor("owner_only")).toBe("forbidden");
    expect(journalOutcomeFor("invalid_input")).toBe("invalid");
  });

  it("normalises values: no actor → both null; bad digest / operation id dropped; durations clamp", () => {
    const row = journalRow({ channel: "sidekick", tool: "nope", actor: null, outcome: "origin_denied", durationMs: -5, responseChars: null, inputSha256: "not-a-hash", operationId: "x" });
    expect(row).toMatchObject({ tool: "unknown", actorId: null, actorRole: null, durationMs: 0, inputSha256: null, operationId: null });
    const ok = journalRow({ channel: "telegram", tool: "ot_help", actor: OWNER, outcome: "ok", durationMs: 12.6, responseChars: 300, inputSha256: "a".repeat(64) });
    expect(ok).toMatchObject({ channel: "telegram", tool: "ot_help", actorId: OWNER.id, actorRole: "owner", durationMs: 13, responseChars: 300 });
  });
});

describe("write and purge", () => {
  it("a failing journal write does not throw", async () => {
    const broken = { insert: () => ({ values: async () => Promise.reject(new Error("boom: secret sql")) }) } as unknown as DbOrTx;
    await expect(writeCommandJournal(broken, { channel: "sidekick", tool: "ot_help", actor: OWNER, outcome: "ok", durationMs: 1, responseChars: 1, inputSha256: null })).resolves.toBe(false);
  });

  it(`purge removes rows older than ${JOURNAL_RETENTION_DAYS} days only`, async () => {
    const now = new Date("2026-12-02T10:00:00Z");
    const day = 24 * 60 * 60 * 1000;
    for (const age of [JOURNAL_RETENTION_DAYS + 5, JOURNAL_RETENTION_DAYS + 1, JOURNAL_RETENTION_DAYS - 1, 1]) {
      expect(await writeCommandJournal(env.handle.db, { channel: "sidekick", tool: "ot_help", actor: OWNER, outcome: "ok", durationMs: 1, responseChars: 10, inputSha256: null, at: new Date(now.getTime() - age * day) })).toBe(true);
    }
    expect(await countCommandJournal(env.handle.db)).toBe(4);
    expect(await purgeCommandJournal(env.handle.db, now)).toBe(2);
    const left = await env.handle.db.select({ at: commandJournal.at }).from(commandJournal);
    expect(left).toHaveLength(2);
    for (const r of left) expect(now.getTime() - r.at.getTime()).toBeLessThan(JOURNAL_RETENTION_DAYS * day);
  });
});
