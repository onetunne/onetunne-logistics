import { Form } from "react-router";
import { hasKey, useLocale, useT, type Locale, type TFunction } from "~/i18n";
import { formatDateTime, formatIsoDate } from "~/lib/format";
import { AUTO_RULES, type AutoChange, type AutoParams, type AutoRuleId, type AutoRuleResult, type AutoRuleState } from "~/modules/autoconfig/types";
import { Badge, Button, Card, Disclosure, Stack, Text, type BadgeTone } from "~/ui";
import { ActionBanner, type ActionResult } from "./action-banner";

/**
 * «Заповнено автоматично» (вкладка «Готовність до запуску», лише власник): що застосунок заповнив сам, з якого джерела й коли,
 * чого чекає та що змінив власник. Дані — збережений звіт modules/autoconfig; кнопка лише ставить позачергову перевірку.
 */

export interface AutoConfigView {
  /** Демо — зовнішніх джерел немає. */
  demo: boolean;
  /** Час останнього проходу; null — ще не було. */
  finishedAt: string | null;
  results: AutoRuleResult[];
  changes: AutoChange[];
}

const STATE_TONE: Record<AutoRuleState | "never", BadgeTone> = {
  applied: "success",
  done: "success",
  owner: "outline",
  waiting: "info",
  failed: "warning",
  never: "outline",
};

const positive = (params: AutoParams, key: string) => typeof params[key] === "number" && params[key] > 0;

/** Додаткові речення правила: лише коли є про що сказати (нулі не показуються). */
const NOTES: Partial<Record<AutoRuleId, readonly { key: string; when: (params: AutoParams) => boolean }[]>> = {
  wheelieBarMaterial: [
    { key: "described", when: (p) => positive(p, "described") },
    { key: "ask", when: (p) => positive(p, "ask") },
    { key: "others", when: (p) => positive(p, "others") },
  ],
  novaPostCabinet: [{ key: "sender", when: (p) => positive(p, "sender") }],
  customsPayer: [{ key: "unknown", when: (p) => positive(p, "unknown") }],
  shopifyCatalog: [
    { key: "dimensions", when: (p) => positive(p, "dimensions") },
    { key: "location", when: (p) => p.location === "ambiguous" },
  ],
};

/** Текст правила: свій для стану (з причиною) → свій для стану → спільний; плюс додаткові речення. */
export function autoRuleText(t: TFunction, locale: Locale, id: AutoRuleId, state: AutoRuleState | "never", raw: AutoParams = {}): string {
  const params: AutoParams = typeof raw.date === "string" ? { ...raw, date: formatIsoDate(raw.date, locale) } : raw;
  const base = `autoconfig.rule.${id}.${state}`;
  const withReason = typeof params.reason === "string" ? `${base}.${params.reason}` : null;
  const key = withReason && hasKey(withReason) ? withReason : hasKey(base) ? base : `autoconfig.state.${state}.text`;
  const notes =
    state === "applied" || state === "done"
      ? (NOTES[id] ?? []).filter((n) => n.when(params)).map((n) => t(`autoconfig.rule.${id}.note.${n.key}`, params))
      : [];
  return [t(key, params), ...notes].join(" ");
}

export function AutoConfigCard({ view, canManage, result, pending }: { view: AutoConfigView; canManage: boolean; result?: ActionResult; pending: boolean }) {
  const t = useT();
  const locale = useLocale();
  const byId = new Map(view.results.map((r) => [r.id, r]));
  return (
    <Card title={t("autoconfig.title")} description={t(view.demo ? "autoconfig.demo" : "autoconfig.intro")}>
      {view.demo ? null : (
        <Stack gap={3}>
          <ActionBanner data={result} />
          <div className="ot-readiness__head">
            <Text variant="body-sm" tone="subdued">
              {view.finishedAt ? t("autoconfig.checkedAt", { date: formatDateTime(view.finishedAt, locale) }) : t("autoconfig.never")}
            </Text>
            {canManage ? (
              <Form method="post">
                <input type="hidden" name="intent" value="runAutoConfig" />
                <Button type="submit" size="sm" loading={pending}>
                  {t("autoconfig.run")}
                </Button>
              </Form>
            ) : null}
          </div>
          <ul className="ot-readiness" data-testid="autoconfig-rules">
            {AUTO_RULES.map((id) => {
              const r = byId.get(id);
              const state = r?.state ?? "never";
              return (
                <li key={id} className="ot-readiness__item" data-autoconfig={id} data-state={state}>
                  <div className="ot-readiness__head">
                    <Text as="span" weight="semibold">
                      {t(`autoconfig.rule.${id}.title`)}
                    </Text>
                    <Badge tone={STATE_TONE[state]}>{t(`autoconfig.state.${state}`)}</Badge>
                  </div>
                  <Text variant="body-sm" tone="subdued">
                    {autoRuleText(t, locale, id, state, r?.params)}
                  </Text>
                </li>
              );
            })}
          </ul>
          {view.changes.length > 0 ? (
            <Disclosure summary={t("autoconfig.changes", { count: view.changes.length })}>
              <ul className="ot-readiness">
                {view.changes.map((c) => (
                  <li key={`${c.rule}:${c.at}`} className="ot-readiness__item">
                    <Text variant="body-sm">
                      {formatDateTime(c.at, locale)} · {t(`autoconfig.rule.${c.rule}.title`)}
                    </Text>
                    <Text variant="body-sm" tone="subdued">
                      {autoRuleText(t, locale, c.rule, "applied", c.params)}
                    </Text>
                  </li>
                ))}
              </ul>
            </Disclosure>
          ) : null}
        </Stack>
      )}
    </Card>
  );
}
