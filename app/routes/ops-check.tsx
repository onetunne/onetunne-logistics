/**
 * POST /ops/check — перевірка справжніх підключень і даних під час розробки (modules/ops): стан, замовлення, готові до
 * накладної, перевірка перед створенням і розрахунок вартості. Лише читання; без підпису — 404, як на неіснуючу адресу.
 */
import type { ActionFunctionArgs } from "react-router";
import type { DatabaseHandle } from "~/db/client.server";
import { getEnv } from "~/lib/env.server";
import { logger } from "~/lib/logger.server";
import { OPS_ACTOR, OPS_BODY_MAX_BYTES, OpsNonces, verifyOpsRequest } from "~/modules/ops/access.server";
import { opsInputSchema, runOpsCheck } from "~/modules/ops/checks.server";

const g = globalThis as unknown as { __otOpsNonces?: OpsNonces; __otOpsDb?: Promise<DatabaseHandle> };
const HEADERS = { "Cache-Control": "no-store" };
const notFound = () => new Response("Not Found", { status: 404, headers: HEADERS });

export const loader = notFound;

export async function action({ request }: ActionFunctionArgs) {
  const env = getEnv();
  if (env.OPS_ACCESS_DISABLED || !env.DATABASE_URL || !env.SHOPIFY_APP_URL || request.method !== "POST") return notFound();
  if (Number(request.headers.get("content-length") ?? Number.NaN) > OPS_BODY_MAX_BYTES || !request.headers.get("x-ot-ops-signature")) return notFound();
  const body = await request.text();
  if (Buffer.byteLength(body) > OPS_BODY_MAX_BYTES) return notFound();
  const header = (name: string) => request.headers.get(`x-ot-ops-${name}`);
  const key = verifyOpsRequest(
    {
      method: request.method,
      // Адреса з налаштувань, а не із запиту: заголовок Host надсилає клієнт.
      host: new URL(env.SHOPIFY_APP_URL).host,
      path: new URL(request.url).pathname,
      body,
      headers: { key: header("key"), time: header("time"), nonce: header("nonce"), signature: header("signature") },
    },
    { now: Date.now(), nonces: (g.__otOpsNonces ??= new OpsNonces()) },
  );
  if (!key) {
    logger.warn("ops.rejected", {});
    return notFound();
  }
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    json = null;
  }
  const input = opsInputSchema.safeParse(json);
  if (!input.success) return Response.json({ error: "invalid_input" }, { status: 400, headers: HEADERS });
  logger.info("ops.check", { key, check: input.data.check });
  try {
    const { getProductionRuntime } = await import("~/server/production-runtime.server");
    const { openPostgresReadOnly } = await import("~/db/client.server");
    const runtime = await getProductionRuntime();
    const { db } = await (g.__otOpsDb ??= openPostgresReadOnly(env.DATABASE_URL));
    const result = await runOpsCheck(
      { mode: "production", basePath: "/app", locale: "uk", db, actor: OPS_ACTOR, carriers: runtime.carriers, shopify: runtime.shopify, now: () => new Date() },
      input.data,
    );
    return Response.json(result, { headers: HEADERS });
  } catch (error) {
    logger.error("ops.check_failed", { check: input.data.check, error });
    return Response.json({ error: "failed", type: error instanceof Error ? error.name : "unknown" }, { status: 500, headers: HEADERS });
  }
}
