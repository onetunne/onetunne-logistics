import type { Db } from "~/db/client.server";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { OWNER } from "../helpers";

/** Вимикає правило «HS-код WHEELIE BAR за країною»: для тестів, де HS-код WHEELIE BAR має бути порожнім. */
export async function disableHsRule(db: Db): Promise<void> {
  const { values, versions } = await loadSettings(db);
  const r = await updateSetting(db, OWNER, "customs", { ...values.customs, wheelieBarHs: { defaultCode: "", countries: [], brokerConfirmed: "" } }, versions.customs);
  if (!r.ok) throw new Error("hs rule not disabled");
}
