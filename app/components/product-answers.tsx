import { useEffect, useRef, useState, type ReactNode } from "react";
import { Form } from "react-router";
import { useLocale, useT } from "~/i18n";
import { formatWeight } from "~/lib/format";
import {
  answerCount,
  encodeExpected,
  HS_CODE_OTHER,
  HS_CODE_SKIP,
  hsCodeAnswer,
  prefilledDescription,
  PRODUCT_ANSWER_FIELDS,
  PRODUCT_ANSWERS_INTENT,
  type ProductAnswerField,
  type ProductAnswerGroup,
  type ProductAnswerHint,
  type ProductAnswerResult,
} from "~/modules/products/product-answers";
import { WHEELIE_BAR_MATERIAL } from "~/modules/products/wheelie-bar";
import { Banner, Button, Disclosure, Stack, Text, TextField, type BannerTone } from "~/ui";
import { useHref } from "./shell";

/**
 * «Одна відповідь на товар» («Готовність до запуску», лише власник): по одному блоку на товар і один — на всі сталеві
 * WHEELIE BAR. Показуються лише поля, яких бракує; записує власник кнопкою блоку (modules/products/product-answers.server.ts).
 * HS-код ніколи не вибрано наперед; опис із накладних наперед лише показано — разом із поясненням, що його підтверджує власник.
 */

const ERROR_TONE: Record<Extract<ProductAnswerResult, { ok: false }>["reason"], BannerTone> = {
  nothing_entered: "info",
  invalid: "critical",
  changed: "warning",
  nothing_to_fill: "info",
};

function ResultBanner({ result }: { result: ProductAnswerResult }) {
  const t = useT();
  if (!result.ok) {
    return (
      <Banner tone={ERROR_TONE[result.reason]}>
        {t(`productAnswers.error.${result.reason}`, { field: result.field ? t(`productAnswers.field.${result.field}`) : "" })}
        {/* Саме поле може бути вище за межами екрана телефона — пояснення є й біля кнопки. */}
        {result.field ? ` ${t(`productAnswers.invalid.${result.field}`)}` : null}
      </Banner>
    );
  }
  const list = PRODUCT_ANSWER_FIELDS.filter((f) => result.filled[f])
    .map((f) => t("productAnswers.savedItem", { field: t(`productAnswers.field.${f}`), count: result.filled[f]! }))
    .join(", ");
  return (
    <Banner tone="success">
      {t("productAnswers.saved", { list })}
      {result.revalidated > 0 ? ` ${t("productAnswers.revalidated", { count: result.revalidated })}` : null}
    </Banner>
  );
}

/** «у ваших накладних: 83 рядки; те саме стоїть і в інших товарів — перевірте». */
function HintNote({ hint }: { hint: ProductAnswerHint }) {
  const t = useT();
  return (
    <Text as="span" variant="body-sm" tone="subdued">
      {t(hint.own ? "productAnswers.hint.lines" : "productAnswers.hint.otherLines", { count: hint.n })}
      {hint.shared ? `; ${t("productAnswers.hint.shared")}` : null}
    </Text>
  );
}

/** Кнопки, які лише підставляють значення в поле (запис — кнопкою блоку). */
function QuickValues({ hints, extra, onPick }: { hints: ProductAnswerHint[]; extra?: string; onPick: (value: string) => void }) {
  const t = useT();
  const rows: { value: string; hint: ProductAnswerHint | null }[] = hints.map((hint) => ({ value: hint.value, hint }));
  if (extra !== undefined && !hints.some((h) => h.value.toLowerCase() === extra.toLowerCase())) rows.push({ value: extra, hint: null });
  if (rows.length === 0) return null;
  return (
    <Stack gap={2}>
      <Text variant="body-sm" tone="subdued">
        {t("productAnswers.hint.pick")}
      </Text>
      {rows.map(({ value, hint }) => (
        <Stack key={value} direction="horizontal" gap={2} align="center">
          <Button size="sm" style={{ whiteSpace: "normal", textAlign: "start" }} onClick={() => onPick(value)}>
            {value}
          </Button>
          {hint ? <HintNote hint={hint} /> : null}
        </Stack>
      ))}
    </Stack>
  );
}

type Draft = Record<Exclude<ProductAnswerField, "hsCode"> | "hsChoice" | "hsOther", string>;

/** HS-код: перемикачі зі значеннями з накладних (жоден не вибрано) + «Інший код»; без підказок — одне поле. */
function HsCodeInput({ id, hints, draft, set, error }: { id: string; hints: ProductAnswerHint[]; draft: Draft; set: (patch: Partial<Draft>) => void; error?: string }) {
  const t = useT();
  const field = (labelHidden: boolean, helpText: string) => (
    <TextField
      id={`${id}-other`}
      name="hsCodeOther"
      label={t(labelHidden ? "productAnswers.hsCode.other" : "productAnswers.hsCode.label")}
      labelHidden={labelHidden}
      inputMode="numeric"
      autoComplete="off"
      maxLength={20}
      value={draft.hsOther}
      // Введений код одразу вибирає «Інший код»; стертий — знімає вибір.
      onChange={(e) => set({ hsOther: e.currentTarget.value, hsChoice: e.currentTarget.value.trim() === "" ? "" : HS_CODE_OTHER })}
      helpText={helpText}
      error={error}
    />
  );
  if (hints.length === 0) return field(false, `${t("productAnswers.hsCode.help")} ${t("productAnswers.hsCode.ask")}`);

  const option = (value: string, label: ReactNode) => (
    <label className="ot-checkbox" key={value}>
      <input type="radio" name="hsCode" value={value} checked={draft.hsChoice === value} onChange={() => set({ hsChoice: value })} />
      <span className="ot-checkbox__label">{label}</span>
    </label>
  );
  return (
    <div className="ot-field" role="radiogroup" aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`}>
      <span id={`${id}-label`} className="ot-field__label">
        {t("productAnswers.hsCode.label")}
      </span>
      <span id={`${id}-help`} className="ot-field__help">
        {t(hints[0]!.own ? "productAnswers.hsCode.hintsOwn" : "productAnswers.hsCode.hintsOther")} {t("productAnswers.hsCode.ask")}
      </span>
      {hints.map((hint) =>
        option(
          hint.value,
          <>
            {hint.value} <HintNote hint={hint} />
            {hint.value.length < 10 ? (
              <Text as="span" variant="body-sm" tone="subdued">
                {` · ${t("productAnswers.hsCode.short")}`}
              </Text>
            ) : null}
          </>,
        ),
      )}
      {option(HS_CODE_OTHER, t("productAnswers.hsCode.other"))}
      {field(true, t("productAnswers.hsCode.help"))}
      {option(HS_CODE_SKIP, t("productAnswers.hsCode.skip"))}
    </div>
  );
}

function GroupForm({ group, result, pendingKey }: { group: ProductAnswerGroup; result?: ProductAnswerResult; pendingKey: string | null }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const prefilled = prefilledDescription(group);
  const [draft, setDraft] = useState<Draft>(() => ({
    hsChoice: "",
    hsOther: "",
    customsDescription: (group.missing.customsDescription ? prefilled : null) ?? "",
    material: "",
    countryOfOrigin: "",
    weightGrams: "",
  }));
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const id = `product-answer-${group.key}`;
  const { missing } = group;
  const errorOf = (field: ProductAnswerField) =>
    result && !result.ok && result.reason === "invalid" && result.field === field ? t(`productAnswers.invalid.${field}`) : undefined;

  const count = answerCount(missing, { ...draft, hsCode: hsCodeAnswer(draft.hsChoice, draft.hsOther) });
  const isPrefilled = prefilled !== null && draft.customsDescription === prefilled;
  // Вписане число — одразу і в кілограмах: видно, якщо кілограми вписано замість грамів.
  const grams = Number(draft.weightGrams.replace(/\s/g, ""));
  const weightHelp = Number.isInteger(grams) && grams > 0 ? t("productAnswers.weightGrams.entered", { weight: formatWeight(grams, locale) }) : t("productAnswers.weightGrams.help");
  const withoutWeight = missing.weightGrams ?? 0;
  const notNamed = group.withoutWeightMore ?? 0;
  return (
    <Form method="post" preventScrollReset>
      <input type="hidden" name="intent" value={PRODUCT_ANSWERS_INTENT} />
      <input type="hidden" name="group" value={group.key} />
      <input type="hidden" name="products" value={group.productIds.join(",")} />
      <input type="hidden" name="expected" value={encodeExpected(missing)} />
      <Stack gap={4}>
        {group.titles.length > 1 ? (
          <Text variant="body-sm" tone="subdued">
            {t("productAnswers.group.products", { titles: group.titles.join(", ") })}
          </Text>
        ) : null}

        {missing.hsCode ? <HsCodeInput id={`${id}-hsCode`} hints={group.hints.hsCode ?? []} draft={draft} set={set} error={errorOf("hsCode")} /> : null}

        {missing.customsDescription ? (
          <Stack gap={2}>
            <TextField
              id={`${id}-customsDescription`}
              name="customsDescription"
              label={t("productAnswers.customsDescription.label")}
              maxLength={200}
              autoComplete="off"
              value={draft.customsDescription}
              onChange={(e) => set({ customsDescription: e.currentTarget.value })}
              helpText={
                isPrefilled
                  ? t("productAnswers.customsDescription.prefilled", { count: group.hints.customsDescription!.find((h) => h.value === prefilled)!.n })
                  : t("productAnswers.customsDescription.help")
              }
              error={errorOf("customsDescription")}
            />
            {isPrefilled ? null : <QuickValues hints={group.hints.customsDescription ?? []} onPick={(customsDescription) => set({ customsDescription })} />}
          </Stack>
        ) : null}

        {missing.material ? (
          <Stack gap={2}>
            <TextField
              id={`${id}-material`}
              name="material"
              label={t("productAnswers.material.label")}
              maxLength={50}
              autoComplete="off"
              value={draft.material}
              onChange={(e) => set({ material: e.currentTarget.value })}
              helpText={
                group.materialAsk
                  ? `${t(`productAnswers.materialAsk.${group.materialAsk}`)} ${t("productAnswers.materialAskHelp")}`
                  : t("productAnswers.material.help")
              }
              error={errorOf("material")}
            />
            <QuickValues hints={group.hints.material ?? []} extra={group.materialAsk ? WHEELIE_BAR_MATERIAL : undefined} onPick={(material) => set({ material })} />
          </Stack>
        ) : null}

        {missing.countryOfOrigin ? (
          <TextField
            id={`${id}-countryOfOrigin`}
            name="countryOfOrigin"
            label={t("productAnswers.countryOfOrigin.label")}
            maxLength={2}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            value={draft.countryOfOrigin}
            onChange={(e) => set({ countryOfOrigin: e.currentTarget.value })}
            helpText={t("productAnswers.countryOfOrigin.help")}
            error={errorOf("countryOfOrigin")}
          />
        ) : null}

        {missing.weightGrams ? (
          <Stack gap={1}>
            <TextField
              id={`${id}-weightGrams`}
              name="weightGrams"
              label={t("productAnswers.weightGrams.label")}
              inputMode="numeric"
              autoComplete="off"
              maxLength={8}
              suffix={t("productAnswers.weightGrams.unit")}
              value={draft.weightGrams}
              onChange={(e) => set({ weightGrams: e.currentTarget.value })}
              helpText={withoutWeight > 1 ? `${weightHelp} ${t("productAnswers.weightGrams.same", { count: withoutWeight })}` : weightHelp}
              error={errorOf("weightGrams")}
            />
            {withoutWeight > 1 ? (
              <Text variant="body-sm" tone="subdued">
                {/* Без ваги всі варіанти кількох товарів — їхні назви вже є на початку блоку. */}
                {group.titles.length > 1 && withoutWeight === group.variants
                  ? t("productAnswers.weightGrams.withoutAll")
                  : t(notNamed > 0 ? "productAnswers.weightGrams.withoutMore" : "productAnswers.weightGrams.without", {
                      names: group.withoutWeight.join(", "),
                      more: notNamed,
                    })}
              </Text>
            ) : null}
            {group.knownWeights.length > 0 ? (
              <Text variant="body-sm" tone="subdued">
                {t("productAnswers.weightGrams.known", { weights: group.knownWeights.map((g) => formatWeight(g, locale)).join(", ") })}
              </Text>
            ) : null}
            {withoutWeight > 1 ? (
              <div style={{ marginInlineStart: -9 }}>
                <Button variant="plain" size="sm" to={href(`products?q=${encodeURIComponent(group.kind === "wheelie_bar" ? "WHEELIE BAR" : group.titles[0]!)}`)}>
                  {t("productAnswers.weightGrams.products")}
                </Button>
              </div>
            ) : null}
          </Stack>
        ) : null}

        {result ? <ResultBanner result={result} /> : null}
        <div>
          <Button type="submit" variant="primary" loading={pendingKey === group.key} disabled={pendingKey !== null && pendingKey !== group.key}>
            {t("productAnswers.save", { count })}
          </Button>
        </div>
      </Stack>
    </Form>
  );
}

/** «Усі WHEELIE BAR · 35 варіантів · бракує: HS-код, опис англійською · за бажанням: вага». */
function GroupSummary({ group }: { group: ProductAnswerGroup }) {
  const t = useT();
  const names = (fields: ProductAnswerField[]) => fields.map((f) => t(`productAnswers.field.${f}`)).join(", ");
  const required = PRODUCT_ANSWER_FIELDS.filter((f) => f !== "weightGrams" && group.missing[f]);
  return (
    <>
      {group.kind === "wheelie_bar" ? t("productAnswers.group.wheelieBar") : group.titles[0]}
      <Text as="span" variant="body-sm" tone="subdued" weight="regular">
        {[
          "",
          t("productAnswers.group.variants", { count: group.variants }),
          ...(required.length > 0 ? [t("productAnswers.missing", { fields: names(required) })] : []),
          ...(group.missing.weightGrams ? [t("productAnswers.optional", { fields: names(["weightGrams"]) })] : []),
        ].join(" · ")}
      </Text>
    </>
  );
}

export function ProductAnswers({
  groups,
  canManage,
  result,
  pendingKey,
}: {
  groups: ProductAnswerGroup[];
  canManage: boolean;
  result?: ProductAnswerResult;
  /** Група, відповідь для якої зараз надсилається. */
  pendingKey: string | null;
}) {
  const t = useT();
  // Повністю заповнена група зникає зі списку: її результат — угорі й на видноті (сторінка на телефоні стає коротшою).
  const orphan = result && !groups.some((g) => g.key === result.key) ? result : null;
  const orphanRef = useRef<HTMLDivElement>(null);
  // Залежність — вміст, а не об'єкт: перемальовування сторінки (надсилається інша відповідь) не прокручує її знову вгору.
  const orphanContent = orphan ? JSON.stringify(orphan) : null;
  useEffect(() => {
    if (orphanContent) orphanRef.current?.scrollIntoView({ block: "center" });
  }, [orphanContent]);
  if (groups.length === 0 && !orphan) return null;
  return (
    <Stack gap={2}>
      {orphan ? (
        <div ref={orphanRef}>
          <ResultBanner result={orphan} />
        </div>
      ) : null}
      {groups.length > 0 ? (
        <Text variant="body-sm" tone="subdued">
          {t("productAnswers.intro")}
          {canManage ? null : ` ${t("productAnswers.readOnly")}`}
        </Text>
      ) : null}
      {groups.map((group, i) => (
        <div key={group.key} data-product-answer={group.key}>
          {canManage ? (
            <Disclosure defaultOpen={i === 0 || result?.key === group.key} summary={<GroupSummary group={group} />}>
              <GroupForm group={group} result={result?.key === group.key ? result : undefined} pendingKey={pendingKey} />
            </Disclosure>
          ) : (
            <Text variant="body-sm" weight="semibold">
              <GroupSummary group={group} />
            </Text>
          )}
        </div>
      ))}
    </Stack>
  );
}
