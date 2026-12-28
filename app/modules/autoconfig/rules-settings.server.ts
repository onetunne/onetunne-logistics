/**
 * Правила автоматичного заповнення розділів налаштувань (types.ts — МАЄ / НІКОЛИ): посилання відстеження, курси НБУ,
 * правила країн. Зміни — лише через наявні сервіси (перевірка, версія, історія, аудит) від імені системи.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { countryRules, issues, orders, settingsHistory } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { addDays, businessDate } from "~/lib/periods";
import { decideCustomsPayer, type CustomsFeesSnapshot } from "~/integrations/carriers/nova-post/customs-fees";
import type { Incoterm } from "~/integrations/carriers/types";
import { confirmDefaultCountryRules, listCountryRules, revalidateCountryOrders } from "~/modules/country-rules/country-rules.server";
import type { CountryRuleValue } from "~/modules/country-rules/schema";
import { loadCustomsFees } from "~/modules/customs/customs-fees.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { NBU_STALE_DAYS } from "~/modules/fx/jobs.server";
import { setNbuEnabled } from "~/modules/fx/nbu-fetch.server";
import { getNbuState } from "~/modules/fx/queries.server";
import { VALIDATABLE_STATUSES } from "~/modules/orders/workflow.server";
import type { SettingsKey, SettingsValue } from "~/modules/settings/schema";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { matchesPostalPattern, normalizePostalCode } from "~/modules/validation/postal";
import type { AutoRule } from "./engine.server";
import type { AutoRuleOutcome } from "./types";

/** Шаблон посилання, який назвав власник (28.12.2026). {number} — номер накладної. */
export const TRACKING_LINK_TEMPLATE = "https://novaposhta.ua/tracking/{number}/";

/**
 * Чи людина ОЧИСТИЛА поле: у якійсь збереженій версії розділу воно було заповнене, а в пізнішій версії, яку зберегла людина,
 * — порожнє. Порожнє поле в розділі, який власник зберігав лише заради інших полів, очищеним не вважається.
 * `filledBySystem` — рахується лише очищення значення, яке заповнив застосунок: пряме доручення власника (28.12.2026)
 * новіше за його ранні зміни.
 */
export async function clearedByPerson<K extends SettingsKey>(
  db: DbOrTx,
  key: K,
  isFilled: (value: Partial<SettingsValue<K>>) => boolean,
  opts: { filledBySystem?: boolean } = {},
): Promise<boolean> {
  const rows = await db
    .select({ value: settingsHistory.value, changedBy: settingsHistory.changedBy })
    .from(settingsHistory)
    .where(eq(settingsHistory.key, key))
    .orderBy(asc(settingsHistory.version));
  let filledBy: string | null = null;
  let cleared = false;
  for (const row of rows) {
    const now = isFilled((row.value ?? {}) as Partial<SettingsValue<K>>);
    if (now) {
      filledBy ??= row.changedBy;
      cleared = false;
    } else if (filledBy !== null) {
      cleared = row.changedBy !== SYSTEM_ACTOR.id && (!opts.filledBySystem || filledBy === SYSTEM_ACTOR.id);
      filledBy = null;
    }
  }
  return cleared;
}

/** Порожній шаблон посилання відстеження → адреса, яку назвав власник. Свій шаблон власника не чіпається. */
export const trackingLinkRule: AutoRule = async ({ svc, memory }) => {
  const { values, versions } = await loadSettings(svc.db);
  if (values.tracking.trackingUrlTemplate.trim()) {
    memory.add("filled");
    return { state: "done" };
  }
  const cleared = memory.has("filled") || (await clearedByPerson(svc.db, "tracking", (v) => Boolean(v.trackingUrlTemplate?.trim()), { filledBySystem: true }));
  if (cleared) return { state: "owner" };
  const saved = await svc.db.transaction((tx) =>
    updateSetting(tx, svc.actor, "tracking", { ...values.tracking, trackingUrlTemplate: TRACKING_LINK_TEMPLATE }, versions.tracking),
  );
  if (!saved.ok) return { state: "failed" };
  memory.add("filled");
  return { state: "applied" };
};

/**
 * Офіційні курси НБУ: один раз вмикає отримання (рішення власника 28.12.2026). Перше отримання ставиться одразу, пропуски
 * від дати першого замовлення дозавантажуються самі (fx/nbu-gaps.server.ts), далі — наявний розклад. Якщо власник потім
 * вимкне НБУ — правило його не вмикає. «Готово» — лише коли курси справді надходять: банк може не відповідати серверу.
 */
export const currencyRatesRule: AutoRule = async ({ svc, memory }): Promise<AutoRuleOutcome> => {
  const settings = await loadFinanceSettings(svc.db);
  if (settings.fx.nbuEnabled) {
    memory.add("enabled");
    const { latestNbuDate: date } = await getNbuState(svc);
    if (!date) return { state: "waiting" };
    const stale = date < addDays(businessDate(svc.now()), -NBU_STALE_DAYS);
    return stale ? { state: "waiting", params: { reason: "stale", date } } : { state: "done", params: { date } };
  }
  const switchedOff = memory.has("enabled") || (await clearedByPerson(svc.db, "finance", (v) => v.fx?.nbuEnabled === true, { filledBySystem: true }));
  if (switchedOff) return { state: "owner" };
  // Причина — в історії фінансових налаштувань, яку читає власник.
  const saved = await setNbuEnabled(svc, { enabled: true, reason: "Автоматичні курси НБУ — доручення власника" });
  if (!saved.ok) return { state: "failed" };
  memory.add("enabled");
  return { state: "applied" };
};

/**
 * «Хто сплачує мито» в правилі країни (лише для показу) — те саме рішення, що й для накладної: умова власника (DDP) у межах
 * довідника Nova Post. null — Nova Post не підтвердила, хто платить: поле лишається «невідомо».
 */
function dutyPayerOf(configured: Incoterm, fees: CustomsFeesSnapshot | null, country: string): CountryRuleValue["dutyPayer"] | null {
  const entry = fees && Object.hasOwn(fees.countries, country) ? (fees.countries[country] ?? null) : null;
  const d = decideCustomsPayer({ configured, country, value: { amount: "0.00", currency: "EUR" }, entry, valueInCountryCurrency: null });
  if (d.reason === "not_confirmed") return null;
  return d.payer === "Recipient" ? "customer" : "company";
}

/**
 * Правила країн: типові правила, яких людина не змінювала, — перевірені (формати індексів звірено з довідником Google) або
 * оновлені до виправлених, а замовлення, яким це знімає перешкоду, перевіряються повторно. Нові країни додає старт
 * сервера (seedReferenceData). Правило customsPayer виконується раніше: відповіді довідника вже збережено.
 */
export const countryRulesRule: AutoRule = async ({ svc }) => {
  const { values } = await loadSettings(svc.db);
  const fees = await loadCustomsFees(svc.db);
  const { confirmed, upgraded } = await confirmDefaultCountryRules(svc, { dutyPayer: (code) => dutyPayerOf(values.customs.incoterm, fees, code) });

  // Замовлення, які вже не перевіряються, проблему не закриють: без умови за статусом правило щоразу «знаходило» б їх знову.
  const blocked = await svc.db
    .select({ code: issues.code, country: countryRules.countryCode, postalCode: orders.shipPostalCode })
    .from(issues)
    .innerJoin(orders, eq(orders.id, issues.orderId))
    .innerJoin(countryRules, eq(countryRules.countryCode, sql`upper(trim(${orders.shipCountryCode}))`))
    .where(
      and(
        inArray(issues.code, ["COUNTRY_UNSUPPORTED", "POSTAL_CODE_INVALID"]),
        eq(issues.status, "open"),
        eq(countryRules.shippingEnabled, true),
        inArray(orders.status, [...VALIDATABLE_STATUSES]),
      ),
    );
  const rules = new Map((await listCountryRules(svc.db)).map((r) => [r.countryCode, r]));
  // Індекс, який нинішня нормалізація вже приймає («D-10115»); справді неправильний повторна перевірка не виправить.
  const fits = (country: string, code: string | null) => {
    const rule = rules.get(country);
    return rule !== undefined && code !== null && matchesPostalPattern(normalizePostalCode(code, rule).value, rule) !== false;
  };
  const countries = new Set([...upgraded, ...blocked.filter((b) => b.code === "COUNTRY_UNSUPPORTED" || fits(b.country, b.postalCode)).map((b) => b.country)]);
  let revalidated = 0;
  for (const code of countries) revalidated += await revalidateCountryOrders(svc, code, { checkedOnly: true });
  const changed = confirmed.length + upgraded.length;
  if (changed === 0 && revalidated === 0) return { state: "done" };
  return { state: "applied", params: { countries: changed, orders: revalidated } };
};
