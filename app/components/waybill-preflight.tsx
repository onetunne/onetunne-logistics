/**
 * Панель «Перевірка перед створенням накладної» (картка накладної на сторінці замовлення).
 * Дані — preflightWaybill (лише читання, нічого не надсилається перевізнику). З адреси одержувача — лише країна, місто, будинок і квартира.
 */
import { carrierProblemText } from "~/components/carrier-problem";
import { useHref } from "~/components/shell";
import { useLocale, useT } from "~/i18n";
import { localizeParams } from "~/i18n/localize";
import { formatMoney, formatWeight } from "~/lib/format";
import type { PreflightSummary, WaybillPreflight } from "~/modules/shipments/preflight.server";
import { Badge, Banner, Button, Disclosure, KeyValueList, Stack, Text } from "~/ui";

export function WaybillPreflightPanel({ preflight, canOpenSettings }: { preflight: WaybillPreflight; canOpenSettings: boolean }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const failed = preflight.checks.filter((c) => !c.ok);
  const { notices } = preflight;
  const s = preflight.summary;
  const headline = failed.length > 0
    ? t("order.preflight.notReady", { count: failed.length })
    : preflight.carrier && !preflight.carrier.canCreate
      ? t("order.preflight.readyLiveOff", { carrier: preflight.carrier.displayName })
      : t("order.preflight.ready");
  const settingsFix = canOpenSettings && failed.some((c) => c.key === "shipper" || c.key === "division");

  const panel = (
    <Disclosure
      defaultOpen={failed.length > 0}
      summary={
        // Лише рядковий вміст: блок (Stack) усередині <summary> переносить заголовок під маркер ▸ на телефоні.
        <>
          <Badge tone={failed.length > 0 ? "critical" : "success"}>{failed.length > 0 ? `✗ ${failed.length}` : "✓"}</Badge>{" "}
          {t("order.preflight.title")}
        </>
      }
    >
      <Stack gap={3}>
        <Text variant="body-sm" tone={failed.length > 0 ? "critical" : "success"}>
          {headline}
        </Text>
        <Stack as="ul" gap={1} className="ot-preflight__checks">
          {preflight.checks.map((c) => (
            <Stack as="li" key={c.key} direction="horizontal" gap={2} align="start" wrap={false}>
              <span aria-hidden="true">{c.ok ? "✓" : "✗"}</span>
              <Text variant="body-sm" tone={c.ok ? "default" : "critical"}>
                {t(c.ok ? `order.preflight.check.${c.key}` : `order.preflight.check.${c.key}.fail`, checkParams(c.params, t, locale))}
              </Text>
            </Stack>
          ))}
        </Stack>
        {settingsFix ? (
          <div>
            <Button size="sm" to={href("settings?tab=sender#sender-division")}>
              {t("order.preflight.fix.settings")}
            </Button>
          </div>
        ) : null}
        {preflight.carrierProblems.length > 0 ? (
          <Stack gap={1}>
            <Text variant="body-sm" weight="semibold">
              {t("order.preflight.problems")}
            </Text>
            <Stack as="ul" gap={1}>
              {preflight.carrierProblems.map((p, i) => (
                <li key={i}>
                  <Text variant="body-sm">{carrierProblemText(p.message, t)}</Text>
                </li>
              ))}
            </Stack>
          </Stack>
        ) : null}
        {s ? (
          <Stack gap={1}>
            <Text variant="body-sm" weight="semibold">
              {t("order.preflight.summary")}
            </Text>
            <KeyValueList
              items={[
                {
                  key: "sender",
                  label: t("order.preflight.sender"),
                  value: s.senderBranch
                    ? s.senderBranchFromDirectory
                      ? s.senderBranch
                      : t("order.preflight.senderText", { branch: s.senderBranch })
                    : "—",
                },
                { key: "recipient", label: t("order.preflight.recipient"), value: [s.recipientCountry, s.recipientCity].filter(Boolean).join(", ") || "—" },
                { key: "building", label: t("order.preflight.building"), value: [s.recipientBuilding, s.recipientUnit].filter(Boolean).join(" · ") || "—" },
                {
                  key: "parcel",
                  label: t("order.preflight.parcel"),
                  value: `${s.packageCode} · ${
                    s.dimensionsCm.length && s.dimensionsCm.width && s.dimensionsCm.height
                      ? t("order.preflight.parcelDims", { length: s.dimensionsCm.length, width: s.dimensionsCm.width, height: s.dimensionsCm.height })
                      : t("order.preflight.parcelNoDims")
                  }`,
                },
                {
                  key: "weight",
                  label: t("order.preflight.weight"),
                  value: `${t("order.preflight.weightValue", {
                    actual: formatWeight(s.actualWeightGrams, locale),
                    volumetric: s.volumetricWeightGrams ? formatWeight(s.volumetricWeightGrams, locale) : "—",
                    chargeable: formatWeight(s.chargeableWeightGrams, locale),
                  })}${s.weightSource === "manual" ? ` (${t("order.preflight.weightManual")})` : ""}`,
                },
                { key: "declared", label: t("order.preflight.declared"), value: formatMoney(s.declaredValue.amount, s.declaredValue.currency, locale) },
                ...(s.customs
                  ? [
                      {
                        key: "customs",
                        label: t("order.preflight.customs"),
                        value: `${t("order.preflight.customsValue", {
                          incoterm: s.customs.incoterm,
                          items: s.customs.items,
                          total: formatMoney(s.customs.total.amount, s.customs.total.currency, locale),
                        })}${s.customs.missingHs > 0 ? ` · ${t("order.preflight.missingHs", { count: s.customs.missingHs })}` : ""}${
                          s.customs.euNoSku > 0 ? ` · ${t("order.preflight.euNoSku", { count: s.customs.euNoSku })}` : ""
                        }`,
                      },
                      ...(s.customs.payer
                        ? [{ key: "payer", label: t("order.preflight.payer"), value: payerText(s.customs.payer, t, locale) }]
                        : []),
                    ]
                  : []),
              ]}
            />
          </Stack>
        ) : null}
        <Text variant="caption" tone="subdued">
          {t("order.preflight.note")}
        </Text>
      </Stack>
    </Disclosure>
  );
  if (notices.length === 0) return panel;
  // Попередження — поза згорнутою панеллю: не блокують, але мають бути видимі ДО створення (напр. «мито сплатить одержувач»).
  return (
    <Stack gap={3}>
      <Banner tone="warning" title={t("order.preflight.notices")}>
        <Stack as="ul" gap={1}>
          {notices.map((n) => (
            <Text as="li" key={n} variant="body-sm">
              {t(`order.preflight.notice.${n}`)}
            </Text>
          ))}
        </Stack>
      </Banner>
      {panel}
    </Stack>
  );
}

/** «Хто платить мито» і чому — одним рядком (рішення decideCustomsPayer). */
export function payerText(
  payer: NonNullable<NonNullable<PreflightSummary["customs"]>["payer"]>,
  t: ReturnType<typeof useT>,
  locale: ReturnType<typeof useLocale>,
): string {
  if (payer.reason === "not_confirmed" && !payer.sent) return t("order.preflight.payer.not_confirmed.notSent");
  const limit = payer.limit ? formatMoney(payer.limit.amount, payer.limit.currency, locale) : "—";
  return t(`order.preflight.payer.${payer.reason}`, { limit });
}

function checkParams(params: Record<string, string | number> | undefined, t: ReturnType<typeof useT>, locale: ReturnType<typeof useLocale>) {
  // Статус замовлення, поля відправника й коди «не справжніх даних» — перекладений текст, а не коди.
  return localizeParams(params, t, locale) ?? {};
}
