/**
 * Стабілізація перед запуском (пакет W): server.mjs на SIGTERM / SIGINT спершу чекає globalThis.__otShutdown(20000)
 * (фоновий обробник перестає брати завдання, дочікується поточного, звільняє оренду — production-runtime.server.ts),
 * потім, як і раніше, server.close → exit 0. Справжній server.mjs у тимчасовому каталозі з підставною збіркою
 * (build/server/index.js лише реєструє __otShutdown і пише в журнал); запитів немає, мережі назовні немає.
 * Межу 25 с не перевіряємо (довго): це Promise.race у server.mjs.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Підставна збірка: hook — тіло globalThis.__otShutdown (або null — без нього, як у демо). */
function stubBuild(hook: string | null): string {
  const lines = ['import fs from "node:fs";', "const log = (line) => fs.appendFileSync(process.env.OT_SHUTDOWN_LOG, line + \"\\n\");"];
  if (hook) lines.push(`globalThis.__otShutdown = async (timeoutMs) => {\n${hook}\n};`);
  lines.push("export const routes = {};");
  return lines.join("\n");
}

async function runServer(hook: string | null, signal: NodeJS.Signals) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ot-shutdown-"));
  dirs.push(dir);
  fs.copyFileSync(path.join(repo, "server.mjs"), path.join(dir, "server.mjs"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
  fs.mkdirSync(path.join(dir, "build/server"), { recursive: true });
  fs.writeFileSync(path.join(dir, "build/server/index.js"), stubBuild(hook));
  fs.symlinkSync(path.join(repo, "node_modules"), path.join(dir, "node_modules"), "dir");
  const logFile = path.join(dir, "shutdown.log");
  fs.writeFileSync(logFile, "");

  const child = spawn(process.execPath, [path.join(dir, "server.mjs")], {
    cwd: dir,
    env: { ...process.env, PORT: "0", NODE_ENV: "production", OT_SHUTDOWN_LOG: logFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr.on("data", (d: Buffer) => (output += d.toString()));
  const exited = new Promise<{ code: number | null; at: number }>((resolve) => child.on("exit", (code) => resolve({ code, at: Date.now() })));
  try {
    const until = Date.now() + 20_000;
    while (!output.includes("ONE TUNNE Logistics:")) {
      if (Date.now() > until || child.exitCode !== null) throw new Error(`server did not start: ${output}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    const sentAt = Date.now();
    child.kill(signal);
    const result = await Promise.race([
      exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`server did not exit: ${output}`)), 20_000)),
    ]);
    return { code: result.code, elapsedMs: result.at - sentAt, log: fs.readFileSync(logFile, "utf8") };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

describe("server.mjs shutdown hook", () => {
  it("SIGTERM: waits for the worker shutdown (20 s budget) before closing, then exits 0", async () => {
    const r = await runServer('log(`start ${timeoutMs}`);\nawait new Promise((resolve) => setTimeout(resolve, 400));\nlog("end");', "SIGTERM");
    expect(r.code).toBe(0);
    expect(r.log).toBe("start 20000\nend\n");
    expect(r.elapsedMs).toBeGreaterThanOrEqual(350);
  });

  it("SIGINT: the same", async () => {
    const r = await runServer('log(`start ${timeoutMs}`);\nawait new Promise((resolve) => setTimeout(resolve, 100));\nlog("end");', "SIGINT");
    expect(r.code).toBe(0);
    expect(r.log).toBe("start 20000\nend\n");
  });

  it("a failing hook or no hook (demo) does not block the exit", async () => {
    const failing = await runServer('log("start");\nthrow new Error("boom");', "SIGTERM");
    expect(failing.code).toBe(0);
    expect(failing.log).toBe("start\n");
    const none = await runServer(null, "SIGTERM");
    expect(none.code).toBe(0);
    expect(none.log).toBe("");
  });
});
