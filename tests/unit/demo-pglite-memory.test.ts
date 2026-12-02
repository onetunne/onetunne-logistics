/**
 * Етап 6, крок S4 (E2): файлова демо-база PGlite стартує з shared_buffers = DEMO_PGLITE_SHARED_BUFFERS (32MB замість
 * типових 128MB PGlite) — пік пам'яті демо на хостингу з 512 МБ; типові параметри старту PGlite збережено (наш параметр
 * додається до PGlite.defaultStartParams, а не замінює їх). Бази тестів у пам'яті — без змін (типові 128MB).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { DEMO_PGLITE_SHARED_BUFFERS, openPglite, type DatabaseHandle } from "~/db/client.server";

async function show(handle: DatabaseHandle, name: "shared_buffers" | "search_path" | "max_worker_processes" | "exit_on_error"): Promise<string> {
  const res = (await handle.db.execute(sql.raw(`show ${name}`))) as unknown as { rows: Array<Record<string, string>> };
  return String(res.rows[0]?.[name]);
}

describe("demo PGlite memory settings", () => {
  it("file-based demo database: shared_buffers = 32MB, PGlite default start parameters kept; reopening keeps it", async () => {
    expect(DEMO_PGLITE_SHARED_BUFFERS).toBe("32MB");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ot-demo-mem-"));
    const dir = path.join(base, "demo-db");
    try {
      let handle = await openPglite(dir);
      expect(await show(handle, "shared_buffers")).toBe("32MB");
      // PGlite.defaultStartParams are still applied (search_path=public, max_worker_processes=0, exit_on_error=false).
      expect(await show(handle, "search_path")).toBe("public");
      expect(await show(handle, "max_worker_processes")).toBe("0");
      expect(await show(handle, "exit_on_error")).toBe("off");
      await handle.db.execute(sql`create table e2_probe (id int)`);
      await handle.close();
      handle = await openPglite(dir);
      expect(await show(handle, "shared_buffers")).toBe("32MB");
      await handle.db.execute(sql`select count(*) from e2_probe`);
      await handle.close();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 120000);

  it("in-memory database (tests): PGlite defaults unchanged (shared_buffers 128MB)", async () => {
    const handle = await openPglite();
    try {
      expect(await show(handle, "shared_buffers")).toBe("128MB");
    } finally {
      await handle.close();
    }
  }, 120000);
});
