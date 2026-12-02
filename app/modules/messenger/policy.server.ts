/**
 * Етап 8 (S8-1A): політика бота з налаштувань власника (settings key "telegram", docs/stage8-design.md §4, §5.6).
 * enabled — головний вимикач; personalData — on_request / off; allowStaff — чи працюють працівники з ботом.
 *
 * disableBotOnUninstall (A3 фінального огляду): Shopify app/uninstalled → enabled = false (решта політики — без змін):
 * бот більше не обслуговує жодного прив'язаного чату (лише «Бот вимкнено власником» раз на годину), не прив'язує нові
 * чати, фонові дії й сповіщення відмовляють. Після повторного встановлення власник сам вмикає бота на сторінці
 * «Telegram» («Правила бота» → «Бот увімкнено»).
 */
import { eq } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { settings } from "~/db/schema";
import { SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { ConflictError } from "~/lib/errors";
import { writeAudit } from "~/modules/audit/audit.server";
import { getSetting, updateSetting } from "~/modules/settings/settings.server";
import type { BotPolicy } from "./types";

export async function loadBotPolicy(db: DbOrTx): Promise<BotPolicy> {
  const value = await getSetting(db, "telegram");
  return { enabled: value.enabled, personalData: value.personalData, allowStaff: value.allowStaff };
}

/**
 * Чи обслуговує бот цього актора за політикою: власник — завжди; працівник — лише з allowStaff (вимкнення діє й на
 * вже прив'язаних працівників, не лише на нові прив'язки).
 */
export function policyAllowsActor(policy: Pick<BotPolicy, "allowStaff">, actor: Pick<Actor, "role">): boolean {
  return actor.role === "owner" || policy.allowStaff;
}

/** Дія журналу аудиту: бота вимкнено, бо застосунок видалено з магазину (без персональних даних — лише причина). */
export const BOT_DISABLED_ON_UNINSTALL_AUDIT = "telegram.bot_disabled";

/** Спроб оновлення налаштування, якщо паралельна зміна змінила його версію між читанням і записом. */
const UNINSTALL_ATTEMPTS = 3;

/**
 * Shopify app/uninstalled: telegram.enabled → false через сервіс налаштувань (SYSTEM_ACTOR — settings.manage, роль owner;
 * версія, історія й settings.update — як завжди) + рядок аудиту telegram.bot_disabled {reason: "app_uninstalled"} — в одній
 * транзакції. Ідемпотентно: бот уже вимкнено → нічого не записується, повертає false; вимкнено цим викликом — true.
 */
export async function disableBotOnUninstall(db: DbOrTx): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await inTransaction(db, async (tx) => {
        // Версія — зі збереженого рядка (навіть недійсне значення має версію; getSetting тоді дає типові правила).
        const [row] = await tx.select({ version: settings.version }).from(settings).where(eq(settings.key, "telegram"));
        const current = await getSetting(tx, "telegram");
        if (!current.enabled) return false;
        const r = await updateSetting(tx, SYSTEM_ACTOR, "telegram", { ...current, enabled: false }, row?.version ?? 0);
        if (!r.ok) throw new Error("messenger: telegram policy could not be saved");
        await writeAudit(tx, SYSTEM_ACTOR, BOT_DISABLED_ON_UNINSTALL_AUDIT, { type: "settings", id: "telegram" }, { reason: "app_uninstalled", version: r.version });
        return true;
      });
    } catch (e) {
      // Паралельна зміна правил (CAS за версією) — перечитати й повторити.
      if (e instanceof ConflictError && attempt < UNINSTALL_ATTEMPTS) continue;
      throw e;
    }
  }
}

/** Транзакція на Db або вкладена (savepoint) на Tx — обидва мають transaction(). */
function inTransaction<T>(db: DbOrTx, fn: (tx: DbOrTx) => Promise<T>): Promise<T> {
  return (db as { transaction: (cb: (tx: DbOrTx) => Promise<T>) => Promise<T> }).transaction(fn);
}
