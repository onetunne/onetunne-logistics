/**
 * Вибір відділення відправлення Nova Post з довідника («Налаштування → Відправник»).
 *
 * Чому окремо від текстового поля «Відділення»: Nova Post приймає у накладній лише відділення з її довідника
 * (`sender.divisionId`). Текст на кшталт «Відділення №5» перевізник не розпізнає.
 * Пошук — GET-запити до ресурсного маршруту …/settings/nova-post-directory (нічого не змінюють); збереження — дія
 * сторінки налаштувань `saveSenderDivision` (сервер ще раз читає довідник і бере дані з відповіді Nova Post).
 */
import { useEffect, useState } from "react";
import { Form, useFetcher } from "react-router";
import { ActionBanner, type ActionResult } from "~/components/action-banner";
import { useShell } from "~/components/shell";
import { useLocale, useT } from "~/i18n";
import { NOVA_POST_DIVISION_NUMBER_PATTERN } from "~/integrations/carriers/nova-post/mapping";
import { formatWeight } from "~/lib/format";
import type { SenderDivision } from "~/modules/settings/schema";
import type { loader as directoryLoader } from "~/pages/nova-post-directory";
import { Banner, Button, Select, Stack, Text, TextField } from "~/ui";

export interface NovaPostDivisionPickerProps {
  division: SenderDivision | null;
  /** Версія розділу «Відправник» (оптимістичне блокування). */
  version: number;
  editable: boolean;
  /** Текст поля «Відділення» (довідковий; показується, якщо його перевізник не розпізнає). */
  carrierBranch: string;
  shipperCountry: string;
  /** Результат останньої дії saveSenderDivision / clearSenderDivision. */
  result: ActionResult | undefined;
  pendingIntent: string | null;
}

export function NovaPostDivisionPicker({ division, version, editable, carrierBranch, shipperCountry, result, pendingIntent }: NovaPostDivisionPickerProps) {
  const t = useT();
  const locale = useLocale();
  const { basePath } = useShell();
  const endpoint = `${basePath}/settings/nova-post-directory`;
  const settlements = useFetcher<typeof directoryLoader>();
  const divisions = useFetcher<typeof directoryLoader>();
  const [editing, setEditing] = useState(division === null);
  const [settlementId, setSettlementId] = useState("");
  const [divisionId, setDivisionId] = useState("");

  // Після збереження нового відділення — згорнути пошук; після «Прибрати» — відкрити.
  const divisionKey = division?.id ?? null;
  useEffect(() => {
    setEditing(divisionKey === null);
  }, [divisionKey]);

  const settlementData = settlements.data?.kind === "settlements" ? settlements.data : null;
  const settlementItems = settlementData?.ok ? settlementData.items : [];
  const divisionData = divisions.data?.kind === "divisions" ? divisions.data : null;
  const divisionItems = divisionData?.ok && String(divisionData.settlementId) === settlementId ? divisionData.items : [];

  const loadDivisions = (id: string) => {
    setSettlementId(id);
    setDivisionId("");
    if (id) divisions.load(`${endpoint}?settlementId=${encodeURIComponent(id)}`);
  };

  // Єдиний знайдений населений пункт — одразу показати його відділення.
  const onlySettlement = settlementItems.length === 1 ? settlementItems[0] : undefined;
  useEffect(() => {
    if (onlySettlement) loadDivisions(String(onlySettlement.id));
    else setSettlementId("");
    // loadDivisions змінюється на кожному рендері; реагуємо лише на нову відповідь пошуку.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settlements.data]);

  const countryMismatch = division !== null && shipperCountry !== "" && division.countryCode !== shipperCountry.toUpperCase();
  const branchText = carrierBranch.trim();
  const textNotRecognised = branchText !== "" && !NOVA_POST_DIVISION_NUMBER_PATTERN.test(branchText);
  const searching = settlements.state !== "idle";
  const loadingDivisions = divisions.state !== "idle";
  const failure = (settlementData && !settlementData.ok ? settlementData.reason : null) ?? (divisionData && !divisionData.ok ? divisionData.reason : null);
  const demo = settlementData?.ok ? settlementData.demo : false;

  return (
    <section className="ot-division-picker" aria-labelledby="division-picker-title" id="sender-division">
      <Stack gap={3}>
        <Stack gap={1}>
          <Text as="h3" variant="heading-sm" id="division-picker-title">
            {t("settings.division.title")}
          </Text>
          <Text variant="body-sm" tone="subdued">
            {t("settings.division.description")}
          </Text>
        </Stack>
        <ActionBanner data={result} />
        {division ? (
          <Stack gap={1}>
            <Text weight="semibold">
              {t("settings.division.selected")}: {division.name}
            </Text>
            <Text variant="body-sm" tone="subdued">
              {t("settings.division.details", {
                settlement: division.settlement,
                address: division.address || "—",
                number: division.number || "—",
                id: division.id,
              })}
              {division.maxWeightGrams ? ` · ${t("settings.division.maxWeight", { weight: formatWeight(division.maxWeightGrams, locale) })}` : ""}
            </Text>
            {countryMismatch ? (
              <Text variant="body-sm" tone="critical">
                {t("settings.division.countryMismatch", { division: division.countryCode, shipper: shipperCountry.toUpperCase() })}
              </Text>
            ) : null}
            {editable ? (
              <Stack direction="horizontal" gap={2} wrap>
                {!editing ? (
                  <Button size="sm" onClick={() => setEditing(true)}>
                    {t("settings.division.change")}
                  </Button>
                ) : null}
                <Form method="post">
                  <input type="hidden" name="intent" value="clearSenderDivision" />
                  <input type="hidden" name="expectedVersion" value={version} />
                  <Button size="sm" variant="plain" type="submit" loading={pendingIntent === "clearSenderDivision"}>
                    {t("settings.division.clear")}
                  </Button>
                </Form>
              </Stack>
            ) : null}
          </Stack>
        ) : (
          <Banner tone="warning" title={t("settings.division.missing.title")}>
            {t("settings.division.missing.body")}
            {textNotRecognised ? ` ${t("settings.division.missing.text", { text: branchText })}` : ""}
          </Banner>
        )}

        {editable && editing ? (
          <Stack gap={3}>
            <settlements.Form method="get" action={endpoint} className="ot-division-picker__search">
              <TextField
                label={t("settings.division.search.label")}
                name="q"
                placeholder={t("settings.division.search.placeholder")}
                autoComplete="off"
                maxLength={60}
                spellCheck={false}
              />
              <Button type="submit" loading={searching}>
                {searching ? t("settings.division.search.searching") : t("settings.division.search.submit")}
              </Button>
            </settlements.Form>
            {demo ? (
              <Text variant="body-sm" tone="subdued">
                {t("settings.division.demo")}
              </Text>
            ) : null}
            {failure ? (
              <div role="alert">
                <Text variant="body-sm" tone="critical">
                  {t(`settings.division.error.${failure}`)}
                </Text>
              </div>
            ) : null}
            {settlementData?.ok && settlementItems.length === 0 ? (
              <Text variant="body-sm" tone="subdued">
                {t("settings.division.empty.settlements")}
              </Text>
            ) : null}
            {settlementItems.length > 1 ? (
              <Select
                label={t("settings.division.settlement.label")}
                name="settlement"
                value={settlementId}
                placeholder={t("settings.division.settlement.choose")}
                options={settlementItems.map((s) => ({ value: String(s.id), label: s.region ? `${s.name} — ${s.region}` : s.name }))}
                onChange={(e) => loadDivisions(e.target.value)}
              />
            ) : null}
            {settlementId && loadingDivisions ? (
              <Text variant="body-sm" tone="subdued">
                {t("settings.division.division.loading")}
              </Text>
            ) : null}
            {settlementId && !loadingDivisions && divisionData?.ok && divisionItems.length === 0 ? (
              <Text variant="body-sm" tone="subdued">
                {t("settings.division.empty.divisions")}
              </Text>
            ) : null}
            {settlementId && divisionItems.length > 0 ? (
              <Form method="post">
                <input type="hidden" name="intent" value="saveSenderDivision" />
                <input type="hidden" name="expectedVersion" value={version} />
                <input type="hidden" name="settlementId" value={settlementId} />
                <Stack gap={3}>
                  <Select
                    label={t("settings.division.division.label")}
                    name="divisionId"
                    value={divisionId}
                    placeholder={t("settings.division.division.choose")}
                    options={divisionItems.map((d) => ({
                      value: String(d.id),
                      label: d.address ? `${d.name} — ${d.address}` : d.name,
                    }))}
                    onChange={(e) => setDivisionId(e.target.value)}
                  />
                  <Stack direction="horizontal" gap={2} wrap>
                    <Button type="submit" variant="primary" disabled={divisionId === ""} loading={pendingIntent === "saveSenderDivision"}>
                      {t("settings.division.save")}
                    </Button>
                    {division ? (
                      <Button variant="plain" onClick={() => setEditing(false)}>
                        {t("settings.division.cancel")}
                      </Button>
                    ) : null}
                  </Stack>
                </Stack>
              </Form>
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </section>
  );
}
