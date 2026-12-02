/**
 * Етап 8 (S8-1A): політика бота з налаштувань власника (settings key "telegram", docs/stage8-design.md §4, §5.6).
 * enabled — головний вимикач; personalData — on_request / off; allowStaff — чи працюють працівники з ботом.
 */
import type { DbOrTx } from "~/db/client.server";
import type { Actor } from "~/domain/permissions";
import { getSetting } from "~/modules/settings/settings.server";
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
