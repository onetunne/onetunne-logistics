/**
 * Резервна копія (пакет B): ресурсний маршрут …/settings/backup/:op (/demo і /app).
 *  - працівник з усіма правами, які можна надати, і ПІДРОБЛЕНИЙ працівник з усіма правами (зокрема settings.manage,
 *    роль staff) — 403 на КОЖНУ дію (стан, завантаження, перевірка, відновлення) до будь-якої роботи: порожня база-ціль
 *    лишається порожньою, журнал копії не пишеться;
 *  - власник: стан, завантаження (gzip, назва файлу, журнал backup.downloaded без персональних даних), перевірка,
 *    відновлення в порожню базу; відмови з кодами (404, 405, 403 чужого сайту, 413, 422, 400, 409 зайнято / непорожня);
 * Контекст запиту підмінено (як у тестах I11): демо-актор і база тесту. PGlite; з TEST_DATABASE_URL — PostgreSQL.
 */
import zlib from "node:zlib";
import { sql } from "drizzle-orm";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import routesConfig from "~/routes";
import type { DatabaseHandle } from "~/db/client.server";
import { seedReferenceData } from "~/db/seed/seed.server";
import { DELEGABLE_PERMISSIONS, PERMISSIONS, makeActor, type Actor } from "~/domain/permissions";
import { tryAcquireBackupSlot } from "~/modules/backup/access.server";
import { rowsOf } from "~/modules/backup/catalog.server";
import { BACKUP_MAX_UPLOAD_BYTES } from "~/modules/backup/format";
import type { RequestContext } from "~/server/types";
import { createTestEnv, openTestDatabase, OWNER, type TestEnv } from "../helpers";
import { backupLines, backupToBuffer, snapshotTables } from "./helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const { loader, action } = await import("~/pages/settings-backup");

const ORIGIN = "https://logistics.example.com";
const STAFF_FULL = makeActor({ id: "backup-staff", displayName: "Staff", role: "staff", overrides: { grant: [...DELEGABLE_PERMISSIONS] } });
const FORGED: Actor = { ...STAFF_FULL, permissions: new Set(PERMISSIONS) };

let env: TestEnv;
let target: DatabaseHandle;
let file: Buffer;

function useContext(actor: Actor, db: DatabaseHandle["db"]) {
  const base = env.ctx(actor);
  m.ctx = { ...base, db, mode: "demo", now: () => new Date(), basePath: "/demo", locale: "uk" } as RequestContext;
}

const get = (op: string, headers: Record<string, string> = {}) =>
  loader({ request: new Request(`${ORIGIN}/demo/settings/backup/${op}`, { headers }), params: { op }, context: {} } as unknown as LoaderFunctionArgs);

const post = (op: string, body: Uint8Array | null, opts: { query?: string; headers?: Record<string, string> } = {}) =>
  action({
    request: new Request(`${ORIGIN}/demo/settings/backup/${op}${opts.query ?? ""}`, {
      method: "POST",
      body: body as unknown as BodyInit | null,
      headers: { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/gzip", ...opts.headers },
    }),
    params: { op },
    context: {},
  } as unknown as ActionFunctionArgs);

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function downloadRows(db: DatabaseHandle["db"]): Promise<Array<{ actor: string; details: string }>> {
  return rowsOf(await db.execute(sql`select actor_id as actor, details::text as details from audit_log where action = 'backup.downloaded' order by created_at`)).map((r) => ({
    actor: String(r.actor),
    details: String(r.details),
  }));
}

beforeAll(async () => {
  env = await createTestEnv({ seed: true });
  file = (await backupToBuffer({ db: env.handle.db, actor: OWNER, now: () => new Date() })).buffer;
  await env.handle.db.execute(sql`delete from audit_log where action = 'backup.downloaded'`);
  target = await openTestDatabase();
  await seedReferenceData(target.db);
}, 600_000);

afterAll(async () => {
  m.ctx = null;
  await target?.close();
  await env?.close();
});

describe("registration", () => {
  it("…/settings/backup/:op is mounted under /demo and /app (resource route, no component)", async () => {
    const tree = routesConfig as unknown as Array<{ path?: string; children?: Array<{ id: string; path?: string; file: string }> }>;
    for (const prefix of ["demo", "app"]) {
      const route = tree.find((r) => r.path === prefix)?.children?.find((c) => c.path === "settings/backup/:op");
      expect(route, prefix).toMatchObject({ id: `${prefix}-settings-backup`, file: "pages/settings-backup.tsx" });
    }
    const mod = await import("~/pages/settings-backup");
    expect((mod as { default?: unknown }).default).toBeUndefined();
  });
});

describe("staff never gets anything (403 before any work)", () => {
  for (const actor of [STAFF_FULL, FORGED]) {
    const who = actor === FORGED ? "forged staff (every permission, role staff)" : "staff with every delegable permission";
    it(`${who}: status, download, verify, restore → 403; the empty target stays empty`, async () => {
      const before = await snapshotTables(target.db);
      useContext(actor, target.db);
      for (const res of [await get("status"), await get("download"), await post("verify", file), await post("restore", file, { query: "?confirm=ВІДНОВИТИ" })]) {
        expect(res.status).toBe(403);
        expect(await jsonOf(res)).toEqual({ ok: false, error: "backup.error.forbidden" });
      }
      useContext(actor, env.handle.db);
      expect((await get("download")).status).toBe(403);
      expect(await downloadRows(env.handle.db)).toEqual([]);
      expect(await snapshotTables(target.db)).toEqual(before);
    });
  }
});

describe("owner", () => {
  it("status: blockers of a working database, no download yet, limits", async () => {
    useContext(OWNER, env.handle.db);
    const res = await get("status");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await jsonOf(res);
    expect(body).toMatchObject({ ok: true, lastDownloadAt: null, stale: true, maxUploadBytes: BACKUP_MAX_UPLOAD_BYTES, confirmWords: { uk: "ВІДНОВИТИ", en: "RESTORE" }, busy: null });
    expect((body.restore as { empty: boolean }).empty).toBe(false);
    expect((body.migration as { idx: number }).idx).toBeGreaterThan(0);
  });

  it("wrong method / unknown action / another site", async () => {
    useContext(OWNER, env.handle.db);
    expect((await get("nothing")).status).toBe(404);
    expect((await get("verify")).status).toBe(404);
    const postStatus = await post("status", file);
    expect(postStatus.status).toBe(405);
    expect(postStatus.headers.get("Allow")).toBe("GET");
    expect((await get("download", { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post("verify", file, { headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
    expect((await post("verify", file, { headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "" } })).status).toBe(403);
  });

  it("download: a gzip attachment named by Kyiv time; the history row has no personal data", async () => {
    useContext(OWNER, env.handle.db);
    const res = await get("download");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/gzip");
    const name = res.headers.get("X-Backup-File")!;
    expect(name).toMatch(/^onetunne-backup-\d{8}-\d{4}\.jsonl\.gz$/);
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="${name}"`);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const body = Buffer.from(await res.arrayBuffer());
    const lines = backupLines(body);
    expect(JSON.parse(lines[0]!)).toMatchObject({ format: "ot-backup", version: 1 });
    expect(JSON.parse(lines.at(-1)!)[0]).toBe("end");
    // Журнал пишеться, коли файл повністю віддано (одразу після кінця потоку).
    let rows: Array<{ actor: string; details: string }> = [];
    for (let i = 0; i < 50 && rows.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
      rows = await downloadRows(env.handle.db);
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toBe(OWNER.id);
    expect(Object.keys(JSON.parse(rows[0]!.details) as object).sort()).toEqual(["bytes", "migrationIdx", "migrationTag", "rows", "tables"]);
    const status = await jsonOf(await get("status"));
    expect(status).toMatchObject({ stale: false, daysSince: 0 });
    expect(typeof status.lastDownloadAt).toBe("string");
  });

  it("verify: good file → 200; damaged → 422 with the reason; too large / empty refused before reading", async () => {
    useContext(OWNER, target.db);
    const ok = await post("verify", file);
    expect(ok.status).toBe(200);
    expect(await jsonOf(ok)).toMatchObject({ ok: true, compatibility: { migration: "same", schema: true } });
    const cut = await post("verify", file.subarray(0, file.length - 100));
    expect(cut.status).toBe(422);
    expect(await jsonOf(cut)).toMatchObject({ ok: false, problem: "truncated" });
    const big = await post("verify", file, { headers: { "Content-Length": String(BACKUP_MAX_UPLOAD_BYTES + 1) } });
    expect(big.status).toBe(413);
    expect(await jsonOf(big)).toEqual({ ok: false, error: "backup.error.file", problem: "too_large" });
    const empty = await post("verify", new Uint8Array(0));
    expect(empty.status).toBe(422);
    expect(await jsonOf(empty)).toMatchObject({ ok: false, problem: "empty" });
    expect(zlib.gunzipSync(file).length).toBeGreaterThan(0);
  });

  it("restore: word required (400), a working database refused (409), busy (409), then restore into the empty target (200)", async () => {
    useContext(OWNER, target.db);
    const word = await post("restore", file, { query: "?confirm=так" });
    expect(word.status).toBe(400);
    expect(await jsonOf(word)).toMatchObject({ ok: false, refusal: "confirmation" });

    useContext(OWNER, env.handle.db);
    const full = await post("restore", file, { query: "?confirm=ВІДНОВИТИ" });
    expect(full.status).toBe(409);
    const refused = await jsonOf(full);
    expect(refused).toMatchObject({ ok: false, refusal: "not_empty", blockers: { empty: false } });

    useContext(OWNER, target.db);
    const release = tryAcquireBackupSlot("download")!;
    try {
      const busy = await post("restore", file, { query: "?confirm=ВІДНОВИТИ" });
      expect(busy.status).toBe(409);
      expect(await jsonOf(busy)).toEqual({ ok: false, error: "backup.error.busy" });
      expect((await post("verify", file)).status).toBe(409);
      expect((await get("download")).status).toBe(409);
    } finally {
      release();
    }

    const res = await post("restore", file, { query: `?confirm=${encodeURIComponent("ВІДНОВИТИ")}` });
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body).toMatchObject({ ok: true, migration: { idx: expect.any(Number) } });
    const restored = await snapshotTables(target.db);
    const source = await snapshotTables(env.handle.db);
    expect(restored.get("orders")).toEqual(source.get("orders"));
    expect(restored.get("shipments")).toEqual(source.get("shipments"));
    const status = await jsonOf(await get("status"));
    expect((status.restore as { empty: boolean }).empty).toBe(false);
  });
});
