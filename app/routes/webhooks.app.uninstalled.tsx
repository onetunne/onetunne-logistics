import type { ActionFunctionArgs } from "react-router";
import { eq } from "drizzle-orm";
import { shopifySessions } from "~/db/schema";
import { getEnv } from "~/lib/env.server";
import { claimWebhook, completeWebhook } from "~/modules/webhooks/dedupe.server";

/** app/uninstalled: видаляємо сесії магазину. Автентичність перевіряє authenticate.webhook (HMAC). */
export async function action({ request }: ActionFunctionArgs) {
  if (!getEnv().shopifyConfigured) return new Response(null, { status: 503 });
  const { getShopify } = await import("~/shopify.server");
  const { getProductionRuntime } = await import("~/server/production-runtime.server");
  const { shop, topic, webhookId } = await (await getShopify()).authenticate.webhook(request);
  const { db } = (await getProductionRuntime()).handle;
  if (!(await claimWebhook(db, { webhookId, topic, shop }))) return new Response();
  try {
    // Бот вимикається лише коли застосунок видалено з прив'язаного магазину (не з іншого, напр. тестового).
    const { isShopAllowed } = await import("~/modules/shopify-sync/store-binding.server");
    const boundStore = await isShopAllowed(db, shop);
    await db.delete(shopifySessions).where(eq(shopifySessions.shop, shop));
    const { recordUninstall } = await import("~/modules/shopify-sync/sync.server");
    await recordUninstall(db, shop);
    // Етап 8 (A3): Telegram-бот не обслуговує прив'язані чати після видалення застосунку (ідемпотентно).
    if (boundStore) await (await import("~/modules/messenger/policy.server")).disableBotOnUninstall(db);
    await completeWebhook(db, webhookId);
  } catch (e) {
    await completeWebhook(db, webhookId, "processing_failed").catch(() => undefined);
    throw e; // 500 → Shopify повторить доставку, і її буде оброблено
  }
  return new Response();
}
