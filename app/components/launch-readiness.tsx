import type { ReactNode } from "react";
import { Form, Link } from "react-router";
import { useLocale, useT, type Locale, type TFunction } from "~/i18n";
import { countryName, formatDateTime } from "~/lib/format";
import type { LaunchReadiness, ReadinessItem } from "~/modules/launch-readiness/readiness.server";
import { READINESS_ANSWERS, readinessSection, type ReadinessAnswer, type ReadinessSection } from "~/modules/launch-readiness/sections";
import type { ProductAnswerGroup, ProductAnswerResult } from "~/modules/products/product-answers";
import { Badge, Banner, Button, Card, Disclosure, Stack, Text } from "~/ui";
import { ActionBanner, type ActionResult } from "./action-banner";
import { ProductAnswers } from "./product-answers";
import { useHref } from "./shell";

/**
 * «Налаштування → Готовність до запуску» (лише власник): один короткий перелік. Спершу питання, на які відповідає лише
 * людина, — одразу на місці; далі те, чого чекаємо від Nova Post, і останній крок; необов'язкове й готове — згорнуто.
 * Дані — loadLaunchReadiness; children — картка «Заповнено автоматично» (одразу після питань).
 */

/** Стан відповідей на цій сторінці: що надсилається і що сервер відповів. */
export interface ReadinessAnswersState {
  canManage: boolean;
  /** Версія розділу «Митні документи», яку бачить власник (оптимістичне блокування). */
  customsVersion: number;
  confirmations: Record<ReadinessAnswer, { result?: ActionResult; pending: boolean }>;
  products: {
    groups: ProductAnswerGroup[];
    result?: ProductAnswerResult;
    /** Відмова ще до запису (немає прав, збій) — без відповіді за групою. */
    failure?: ActionResult;
    pendingKey: string | null;
  };
}

/** Переліки країн у параметрах: «DE:4,PL,+3» → «Німеччина (4), Польща та ще 3». */
const COUNTRY_PARAMS = ["countries", "blocked", "disabled", "sender", "recipient", "unknown"] as const;

function countryNames(t: TFunction, locale: Locale, list: string): string {
  const parts = list.split(",").filter(Boolean);
  const more = parts.at(-1)?.startsWith("+") ? parts.pop()!.slice(1) : null;
  const names = parts.map((part) => {
    const [code, n] = part.split(":");
    return n ? `${countryName(code, locale)} (${n})` : countryName(code, locale);
  });
  return more ? `${names.join(", ")} ${t("readiness.more", { count: more })}` : names.join(", ");
}

/** Коди в параметрах → назви мовою інтерфейсу, час → за Києвом. */
function localizeParams(t: TFunction, locale: Locale, item: ReadinessItem): Record<string, string | number> {
  const p: Record<string, string | number> = { ...item.params };
  const label = (key: string, prefix: string) => {
    if (typeof p[key] === "string" && p[key] !== "") p[key] = t(`${prefix}.${p[key]}`);
  };
  label("exportReason", "settings.customs.exportReason");
  label("invoiceType", "settings.customs.invoiceType");
  label("payer", "settings.novaPost.payerType");
  label("mode", "settings.automation.mode");
  if (typeof p.at === "string") p.at = p.at ? formatDateTime(p.at, locale) : "—";
  for (const key of COUNTRY_PARAMS) if (typeof p[key] === "string") p[key] = countryNames(t, locale, p[key]);
  if (typeof p.fields === "string") {
    p.fields = p.fields.split(",").map((f) => t(`settings.shipper.field.${f}`)).join(", ");
  }
  if (typeof p.lacking === "string") {
    p.lacking = p.lacking
      .split(",")
      .map((part) => part.split(":"))
      .map(([field, n]) => `${t(`productAnswers.field.${field}`)} — ${n}`)
      .join(", ");
  }
  return p;
}

/** Текст пункту: речення стану (з причиною) і додаткові речення, які зараз доречні. */
function readinessLines(t: TFunction, locale: Locale, item: ReadinessItem): string[] {
  if (item.state === "na") return [t("readiness.state.na.text")];
  const params = localizeParams(t, locale, item);
  const base = `readiness.${item.group}.${item.item}`;
  const reason = typeof item.params.reason === "string" ? `.${item.params.reason}` : "";
  return [t(`${base}.${item.state}${reason}`, params), ...item.notes.map((note) => t(`${base}.note.${note}`, params))];
}

export const readinessText = (t: TFunction, locale: Locale, item: ReadinessItem): string => readinessLines(t, locale, item).join(" ");

const isProducts = (item: ReadinessItem) => item.group === "products" && item.item === "customs";
const answerOf = (item: ReadinessItem): ReadinessAnswer | null =>
  item.group === "customs" && Object.hasOwn(READINESS_ANSWERS, item.item) ? (item.item as ReadinessAnswer) : null;

/** Що вже видно в накладних, які Nova Post прийняла, — поруч із запитанням; висновок — за власником. */
function evidenceText(t: TFunction, locale: Locale, answer: ReadinessAnswer, evidence: LaunchReadiness["evidence"]): string | null {
  if (!evidence) return null;
  if (answer === "manufacturer") {
    if (evidence.producers.length === 0) return null;
    return t("readiness.evidence.producers", {
      producers: evidence.producers.map((p) => `${p.value} (${p.n})`).join(", "),
      lines: evidence.lines,
    });
  }
  const accepted = evidence.registrationCountries.map((c) => `${c.value}:${c.n}`).join(",");
  return accepted ? t("readiness.evidence.registration", { countries: countryNames(t, locale, accepted) }) : null;
}

/**
 * Де показати відповідь на форму товарів. Щойно заповнені обов'язкові дані прибирають питання з переліку (лишається хіба
 * необов'язкова вага) — тоді результат стоїть на місці питання, а не в згорнутому розділі.
 */
function productsPlace(item: ReadinessItem | undefined, answers: ReadinessAnswersState["products"]): "row" | "question" | null {
  const { result, failure } = answers;
  if (!item || (!result && !failure)) return null;
  if (item.state === "todo") return "row";
  if (item.state !== "optional") return "question";
  return result?.ok && Object.keys(result.filled).some((f) => f !== "weightGrams") ? "question" : "row";
}

/** Текстова кнопка має внутрішній відступ: без цього посилання стоїть правіше за текст пункту. */
const PLAIN_LINK_ALIGN = { marginInlineStart: -9 } as const;

function ReadinessRow({ item, children, link = true }: { item: ReadinessItem; children?: ReactNode; link?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const section = readinessSection(item.state);
  return (
    <li className="ot-readiness__item" data-readiness={`${item.group}.${item.item}`} data-state={item.state}>
      <div className="ot-readiness__head">
        <Text as="span" weight="semibold">
          {t(`readiness.${item.group}.${item.item}.title`)}
        </Text>
        {item.state === "info" ? <Badge>{t("readiness.state.info")}</Badge> : null}
      </div>
      {readinessLines(t, locale, item).map((line) => (
        <Text key={line} variant="body-sm" tone={section === "decision" ? "default" : "subdued"}>
          {line}
        </Text>
      ))}
      {children}
      {link && item.href && section !== "done" ? (
        <div style={PLAIN_LINK_ALIGN}>
          <Button variant="plain" to={href(item.href)}>
            {t("readiness.open")}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

/** Заява власника для митниці: доказ із накладних і одна кнопка; відмова сервера — поруч із нею. */
function ConfirmationRow({ item, answer, evidence, answers }: { item: ReadinessItem; answer: ReadinessAnswer; evidence: LaunchReadiness["evidence"]; answers: ReadinessAnswersState }) {
  const t = useT();
  const locale = useLocale();
  const { result, pending } = answers.confirmations[answer];
  const shown = evidenceText(t, locale, answer, evidence);
  return (
    <ReadinessRow item={item} link={!answers.canManage}>
      {shown ? (
        <Text variant="body-sm" tone="subdued">
          {shown}
        </Text>
      ) : null}
      <ActionBanner data={result} />
      {answers.canManage ? (
        <Form method="post" preventScrollReset>
          <input type="hidden" name="intent" value={READINESS_ANSWERS[answer]} />
          <input type="hidden" name="expectedVersion" value={answers.customsVersion} />
          <Button type="submit" variant="primary" loading={pending}>
            {t(`readiness.answer.${answer}`)}
          </Button>
        </Form>
      ) : null}
    </ReadinessRow>
  );
}

function ProductsRow({ item, answers, place }: { item: ReadinessItem; answers: ReadinessAnswersState; place: "row" | "question" | null }) {
  const { groups, result, failure, pendingKey } = answers.products;
  // Відповіді — просто тут: загальне «Відкрити» під ними плутали б із кнопкою запису.
  return (
    <ReadinessRow item={item} link={!answers.canManage || groups.length === 0}>
      {place === "row" ? <ActionBanner data={failure} /> : null}
      <ProductAnswers groups={groups} canManage={answers.canManage} result={place === "row" ? result : undefined} pendingKey={pendingKey} />
    </ReadinessRow>
  );
}

export function LaunchReadinessSection({ readiness, answers, children }: { readiness: LaunchReadiness; answers: ReadinessAnswersState; children?: ReactNode }) {
  const t = useT();
  const locale = useLocale();
  const shown = readiness.items.filter((i) => i.state !== "na");
  const inSection = (section: ReadinessSection) => shown.filter((i) => readinessSection(i.state) === section);
  const decision = inSection("decision");
  const waiting = inSection("waiting");
  const last = inSection("last");
  const optional = inSection("optional");
  const done = inSection("done");
  const place = productsPlace(readiness.items.find(isProducts), answers.products);

  const row = (item: ReadinessItem) => {
    const key = `${item.group}.${item.item}`;
    const answer = answerOf(item);
    if (answer && item.state === "todo") return <ConfirmationRow key={key} item={item} answer={answer} evidence={readiness.evidence} answers={answers} />;
    if (isProducts(item)) return <ProductsRow key={key} item={item} answers={answers} place={place} />;
    return <ReadinessRow key={key} item={item} />;
  };
  /** Питання, на яке щойно відповіли: сам пункт уже в «готово», а на його місці — що записано. */
  const answered = (item: ReadinessItem): ReactNode => {
    const answer = answerOf(item);
    if (answer && item.state !== "todo") return answers.confirmations[answer].result ? <ActionBanner data={answers.confirmations[answer].result} /> : null;
    if (!isProducts(item) || place !== "question") return null;
    return answers.products.failure ? (
      <ActionBanner data={answers.products.failure} />
    ) : (
      <ProductAnswers groups={[]} canManage={answers.canManage} result={answers.products.result} pendingKey={null} />
    );
  };

  const decisionRows = shown.flatMap((item) => {
    if (item.state === "todo") return [row(item)];
    const note = answered(item);
    if (!note) return [];
    const key = `${item.group}.${item.item}`;
    return [
      <li key={key} className="ot-readiness__item" data-readiness-answered={key}>
        <Text as="span" weight="semibold">
          {t(`readiness.${key}.title`)}
        </Text>
        {note}
      </li>,
    ];
  });
  const collapsed = (section: "optional" | "done", count: number) => (
    <Text as="span" variant="heading-sm">
      {t(`readiness.section.${section}`, { count })}
    </Text>
  );

  return (
    <Stack gap={4}>
      <Card title={t("readiness.title")} description={t("readiness.intro")}>
        <Stack gap={2}>
          <div className="ot-readiness__summary" data-testid="readiness-summary">
            <Badge tone={decision.length > 0 ? "warning" : "success"}>{t("readiness.summary.todo", { count: decision.length })}</Badge>
            {/* Нулі не показуємо (у демо, наприклад, нічого чекати від Nova Post) — менше шуму. */}
            {waiting.length > 0 ? <Badge tone="info">{t("readiness.summary.api", { count: waiting.length })}</Badge> : null}
            {last.length > 0 ? <Badge tone="outline">{t("readiness.summary.later", { count: last.length })}</Badge> : null}
            {optional.length > 0 ? <Badge tone="outline">{t("readiness.summary.optional", { count: optional.length })}</Badge> : null}
            <Badge tone="success">{t("readiness.summary.done", { count: done.length })}</Badge>
          </div>
          <Text variant="body-sm" tone="subdued">
            {t("readiness.checkedAt", { date: formatDateTime(readiness.checkedAt, locale) })}
          </Text>
        </Stack>
      </Card>

      <div data-readiness-section="decision">
        <Card title={t("readiness.section.decision")}>
          <Stack gap={3}>
            {decisionRows.length > 0 ? <ul className="ot-readiness">{decisionRows}</ul> : null}
            {decision.length === 0 ? <Banner tone="success">{t("readiness.section.decision.none")}</Banner> : null}
          </Stack>
        </Card>
      </div>

      {children}

      {waiting.length > 0 ? (
        <div data-readiness-section="waiting">
          <Card title={t("readiness.section.waiting")} description={t("readiness.section.waiting.text")}>
            <ul className="ot-readiness">{waiting.map(row)}</ul>
          </Card>
        </div>
      ) : null}

      {last.length > 0 ? (
        <div data-readiness-section="last">
          <Card title={t("readiness.section.last")}>
            <ul className="ot-readiness">{last.map(row)}</ul>
          </Card>
        </div>
      ) : null}

      {optional.length > 0 ? (
        <div data-readiness-section="optional">
          <Card>
            <Disclosure summary={collapsed("optional", optional.length)} defaultOpen={place === "row" && optional.some(isProducts)}>
              <Stack gap={3}>
                <Text variant="body-sm" tone="subdued">
                  {t("readiness.section.optional.text")}
                </Text>
                <ul className="ot-readiness">{optional.map(row)}</ul>
              </Stack>
            </Disclosure>
          </Card>
        </div>
      ) : null}

      <div data-readiness-section="done">
        <Card>
          <Disclosure summary={collapsed("done", done.length)}>
            <Stack gap={4}>
              {[...new Set(done.map((i) => i.group))].map((group) => (
                <Stack key={group} gap={2}>
                  <Text as="h3" variant="body-sm" tone="subdued" weight="semibold">
                    {t(`readiness.group.${group}`)}
                  </Text>
                  <ul className="ot-readiness">{done.filter((i) => i.group === group).map(row)}</ul>
                </Stack>
              ))}
              {shown.length < readiness.items.length ? (
                <Text variant="body-sm" tone="subdued">
                  {t("readiness.state.na.text")}
                </Text>
              ) : null}
            </Stack>
          </Disclosure>
        </Card>
      </div>
    </Stack>
  );
}

/** Головна (лише власник): скільки питань чекають саме на вас — посилання на «Готовність до запуску». */
export function ReadinessReminder({ todo }: { todo: number }) {
  const t = useT();
  const href = useHref();
  return (
    <div data-testid="home-readiness">
      <Banner tone="warning" title={t("readiness.dashboard.title")} action={<Link to={href("settings?tab=readiness")}>{t("readiness.dashboard.link")}</Link>}>
        {t("readiness.dashboard.body", { todo })}
      </Banner>
    </div>
  );
}
