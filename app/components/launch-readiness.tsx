import { Link } from "react-router";
import { useLocale, useT, type Locale, type TFunction } from "~/i18n";
import { countryName, formatDateTime } from "~/lib/format";
import type { LaunchReadiness, ReadinessGroup, ReadinessItem, ReadinessState } from "~/modules/launch-readiness/readiness.server";
import { Badge, Banner, Button, Card, Stack, Text, type BadgeTone } from "~/ui";
import { useHref } from "./shell";

/**
 * «Налаштування → Готовність до запуску»: пункти за групами (картка на групу), стан кожного пункту, коротке пояснення
 * й посилання туди, де це заповнюється. Лише власник (loader налаштувань); дані — loadLaunchReadiness.
 */

const STATE_TONE: Record<ReadinessState, BadgeTone> = {
  todo: "warning",
  api: "info",
  later: "outline",
  ok: "success",
  info: "neutral",
  na: "outline",
};

/** Параметри з кодами → підписи (умови поставки, платник, режим) і дати → час Києва. */
function localizeParams(t: TFunction, locale: Locale, item: ReadinessItem): Record<string, string | number> {
  const p: Record<string, string | number> = { ...item.params };
  const label = (key: string, prefix: string) => {
    const v = p[key];
    if (typeof v === "string" && v !== "") p[key] = t(`${prefix}.${v}`);
  };
  label("incoterm", "settings.customs.incoterm");
  label("exportReason", "settings.customs.exportReason");
  label("invoiceType", "settings.customs.invoiceType");
  label("payer", "settings.novaPost.payerType");
  label("mode", "settings.automation.mode");
  if (typeof p.at === "string") p.at = p.at ? formatDateTime(p.at, locale) : "—";
  // Країни: «DE:4,PL:3» → «Німеччина (4), Польща (3)»; «DE,FR» → «Німеччина, Франція».
  if (item.item === "countries") {
    const names = (v: string | number | undefined) =>
      String(v ?? "")
        .split(",")
        .filter(Boolean)
        .map((part) => {
          if (part === "…") return part;
          const [code, n] = part.split(":");
          return n ? `${countryName(code, locale)} (${n})` : countryName(code, locale);
        })
        .join(", ");
    p.countries = names(p.countries);
    p.blocked = names(p.blocked);
  }
  if (typeof p.fields === "string") {
    p.fields = p.fields
      .split(",")
      .filter(Boolean)
      .map((f) => t(`settings.shipper.field.${f}`))
      .join(", ");
  }
  return p;
}

export function readinessText(t: TFunction, locale: Locale, item: ReadinessItem): string {
  if (item.state === "na") return t("readiness.state.na.text");
  const params = localizeParams(t, locale, item);
  const base = `readiness.${item.group}.${item.item}.${item.state}`;
  const text = t(typeof item.params.reason === "string" ? `${base}.${item.params.reason}` : base, params);
  return item.group === "operations" && item.item === "automation" && item.params.paused === 1
    ? `${text} ${t("readiness.operations.automation.paused")}`
    : text;
}

function ReadinessRow({ item }: { item: ReadinessItem }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const params = localizeParams(t, locale, item);
  return (
    <li className="ot-readiness__item" data-readiness={`${item.group}.${item.item}`} data-state={item.state}>
      <div className="ot-readiness__head">
        <Text as="span" weight="semibold">
          {t(`readiness.${item.group}.${item.item}.title`, params)}
        </Text>
        <Badge tone={STATE_TONE[item.state]}>{t(`readiness.state.${item.state}`)}</Badge>
      </div>
      <Text variant="body-sm" tone="subdued">
        {readinessText(t, locale, item)}
      </Text>
      {item.href && (item.state === "todo" || item.state === "api") ? (
        <div>
          <Button variant="plain" to={href(item.href)}>
            {t("readiness.open")}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

export function LaunchReadinessSection({ readiness }: { readiness: LaunchReadiness }) {
  const t = useT();
  const locale = useLocale();
  const groups = new Map<ReadinessGroup, ReadinessItem[]>();
  for (const item of readiness.items) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  const c = readiness.counts;
  const allDone = c.todo === 0 && c.api === 0 && c.later === 0;
  return (
    <Stack gap={4}>
      <Card title={t("readiness.title")} description={t("readiness.intro")}>
        <Stack gap={2}>
          <div className="ot-readiness__summary" data-testid="readiness-summary">
            <Badge tone={c.todo > 0 ? "warning" : "success"}>{t("readiness.summary.todo", { count: c.todo })}</Badge>
            {/* Нульові «чекають API» / «останній крок» не показуємо (у демо їх немає) — менше шуму. */}
            {c.api > 0 ? <Badge tone="info">{t("readiness.summary.api", { count: c.api })}</Badge> : null}
            {c.later > 0 ? <Badge tone="outline">{t("readiness.summary.later", { count: c.later })}</Badge> : null}
            <Badge tone="success">{t("readiness.summary.ok", { count: c.ok })}</Badge>
          </div>
          {allDone ? <Banner tone="success">{t("readiness.summary.allDone")}</Banner> : null}
          <Text variant="body-sm" tone="subdued">
            {t("readiness.checkedAt", { date: formatDateTime(readiness.checkedAt, locale) })}
          </Text>
        </Stack>
      </Card>
      {[...groups.entries()].map(([group, items]) => (
        <Card key={group} title={t(`readiness.group.${group}`)}>
          {items.every((i) => i.state === "na") ? (
            <Text tone="subdued">{t("readiness.state.na.text")}</Text>
          ) : (
            <ul className="ot-readiness" data-readiness-group={group}>
              {items
                .filter((i) => i.state !== "na")
                .map((item) => (
                  <ReadinessRow key={`${item.group}.${item.item}`} item={item} />
                ))}
            </ul>
          )}
        </Card>
      ))}
    </Stack>
  );
}

/** Головна (лише власник): скільки ще пунктів залишилось — посилання на «Готовність до запуску». */
export function ReadinessReminder({ todo, api }: { todo: number; api: number }) {
  const t = useT();
  const href = useHref();
  return (
    <div data-testid="home-readiness">
      <Banner
        tone={todo > 0 ? "warning" : "info"}
        title={t("readiness.dashboard.title")}
        action={<Link to={href("settings?tab=readiness")}>{t("readiness.dashboard.link")}</Link>}
      >
        {t("readiness.dashboard.body", { todo, api })}
      </Banner>
    </div>
  );
}
