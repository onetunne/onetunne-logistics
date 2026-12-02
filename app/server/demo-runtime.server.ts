import fs from "node:fs";
import path from "node:path";
import {
  initRuntimeWithBackoff,
  openPglite,
  type DatabaseHandle,
  type RuntimeInitState,
  type RuntimeInitStep,
} from "~/db/client.server";
import { seedDemoData } from "~/db/seed/seed.server";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { DemoShopifyGateway } from "~/integrations/shopify/types";
import { createCarrierRegistry, DbSandboxStore, TestCarrierAdapter } from "~/integrations/carriers";
import type { CarrierRegistry } from "~/integrations/carriers/types";
import { getEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import { getSetting } from "~/modules/settings/settings.server";
import type { Db } from "~/db/client.server";
import type { ServiceContext } from "./types";

/**
 * Середовище демо: окрема вбудована база PGlite (ніколи не DATABASE_URL), тестовий перевізник,
 * Shopify-шлюз без мережевих запитів. Нічого реального не створюється й не надсилається.
 */
export interface DemoRuntime {
  handle: DatabaseHandle;
  carriers: CarrierRegistry;
}

const g = globalThis as unknown as { __otDemoRuntimeInit?: RuntimeInitState<DemoRuntime> };

export function createDemoCarriers(db: Db): CarrierRegistry {
  const testCarrier = new TestCarrierAdapter({
    store: new DbSandboxStore(db),
    getSimulation: async () => (await getSetting(db, "testCarrier")).simulation,
  });
  return createCarrierRegistry([testCarrier], testCarrier.code);
}

export function demoServiceContext(runtime: DemoRuntime, actor = SYSTEM_ACTOR): ServiceContext {
  return {
    mode: "demo",
    db: runtime.handle.db,
    actor,
    carriers: runtime.carriers,
    shopify: new DemoShopifyGateway(),
    now: () => new Date(),
  };
}

/** Шаблон бази, створений під час збірки (scripts/prepare-demo-db.mjs). */
const TEMPLATE_DIR = path.resolve(process.cwd(), "build", "demo-db-template");

/** Новий каталог демо-бази створюється копіюванням шаблону — без важкої ініціалізації PostgreSQL. */
function prepareDataDir(dir: string): void {
  const target = path.resolve(dir);
  if (fs.existsSync(target) || !fs.existsSync(TEMPLATE_DIR)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(TEMPLATE_DIR, target, { recursive: true });
}

async function init(step: (name: RuntimeInitStep) => void): Promise<DemoRuntime> {
  step("config");
  const env = getEnv();
  const dir = env.DEMO_DATA_DIR === "memory" ? undefined : (env.DEMO_DATA_DIR ?? ".data/demo-db");
  step("prepare");
  if (dir) prepareDataDir(dir);
  step("open");
  const handle = await openPglite(dir);
  try {
    step("setup");
    const runtime: DemoRuntime = { handle, carriers: createDemoCarriers(handle.db) };
    step("seed");
    await seedDemoData(demoServiceContext(runtime));
    logger.info("demo.runtime_ready", { storage: dir ? "file" : "memory" });
    return runtime;
  } catch (e) {
    // Невдалий запуск повторюється (getDemoRuntime, після затримки) — відкриту базу треба закрити, інакше кожна
    // спроба лишала б ще один екземпляр PGlite (сотні МБ) і процес вичерпав би пам'ять.
    await handle.close().catch(() => {});
    throw e;
  }
}

/** Після невдалого запуску — повтор не частіше, ніж дозволяє затримка (initRuntimeWithBackoff), журнал demo.runtime_failed. */
export function getDemoRuntime(): Promise<DemoRuntime> {
  g.__otDemoRuntimeInit ??= {};
  return initRuntimeWithBackoff(g.__otDemoRuntimeInit, init, { event: "demo.runtime_failed" });
}
