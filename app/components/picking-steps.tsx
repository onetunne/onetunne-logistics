/**
 * Комплектація замовлення на сторінках застосунку (екран пакування picking/:orderId і картка «Пакування» на сторінці
 * замовлення): кроки «Узято в роботу» → «Зібрано» → «Запаковано» з іменем працівника й часом (Київ) і ті самі дії, що в
 * Telegram (modules/packing/picking.server.ts). Головна кнопка — наступний крок; виконані кроки лишаються видимими.
 *
 * Форми надсилаються fetcher-ом у дію екрана пакування (actionHref) — сторінка лишається тією самою, дані
 * перечитуються. Подвійне надсилання блокує SubmitGuard (root.tsx); дозволи й стан перевіряє сервер (кнопки — лише
 * підказка, pickingActionsFor).
 */
import { useFetcher } from "react-router";
import { ActionBanner, type ActionResult } from "~/components/action-banner";
import { useLocale, useT } from "~/i18n";
import { formatDateTime } from "~/lib/format";
import { MAX_PICKING_NOTE_LENGTH, PICKING_PROBLEM_REASONS } from "~/modules/packing/constants";
import { pickingNextStep, type PickingActions, type PickingState, type PickingStepView } from "~/modules/packing/picking-actions";
import { Banner, Button, ConfirmSubmitButton, Disclosure, Select, Stack, Text, TextField, VisuallyHidden } from "~/ui";

/** Інтенти дії екрана пакування (app/pages/packing-order.tsx). */
export const PICKING_INTENTS = {
  take: "pickTake",
  picked: "pickDone",
  pack: "pickPack",
  release: "pickRelease",
  unpack: "pickUnpack",
  missing: "pickMissing",
  problem: "pickProblem",
} as const;

/** «Запаковано» до накладної: що буде списано (відбиток переліку — сервер звіряє його перед списанням). */
export interface PickingPackPreview {
  materialsKey: string;
  materials: ReadonlyArray<{ name: string; required: number }>;
  boxName: string | null;
  /** Вагу посилки не записано, а без неї накладну не створять — попередити перед «Запаковано» (не забороняти). */
  weightNeeded: boolean;
}

export interface PickingStepsProps {
  state: PickingState;
  actions: PickingActions;
  /** Позиції для «Немає товару». */
  items: ReadonlyArray<{ lineId: string; label: string; quantity: number }>;
  /** Шлях дії екрана пакування цього замовлення. */
  actionHref: string;
  /** Дані підтвердження «Запаковано» (лише пакування в роботі до накладної; інакше кнопки «Запаковано» тут немає). */
  pack: PickingPackPreview | null;
  /** Головна кнопка наступного кроку (з накладною на екрані пакування — «Почати пакування» / «Запаковано» етапу 5). */
  main?: boolean;
}

function StepRow({ label, step }: { label: string; step: PickingStepView | null }) {
  const t = useT();
  const locale = useLocale();
  const done = step !== null;
  return (
    <Stack as="li" direction="horizontal" gap={2} align="start" wrap={false}>
      <span aria-hidden="true">
        <Text as="span" weight="semibold" tone={done ? "success" : "subdued"}>
          {done ? "✓" : "○"}
        </Text>
      </span>
      <Stack as="span" gap={0}>
        <Text as="span" variant="body-sm" weight="semibold" tone={done ? "default" : "subdued"}>
          {label}
        </Text>
        <Text as="span" variant="caption" tone="subdued">
          {done ? t("packing.picking.step.by", { name: step.name ?? "—", time: formatDateTime(step.at, locale) }) : t("packing.picking.step.pending")}
        </Text>
      </Stack>
    </Stack>
  );
}

export function PickingSteps({ state, actions, items, actionHref, pack, main = true }: PickingStepsProps) {
  const t = useT();
  const locale = useLocale();
  const fetcher = useFetcher<ActionResult>();
  const busyIntent = fetcher.state !== "idle" ? fetcher.formData?.get("intent") : null;
  const busy = busyIntent !== null && busyIntent !== undefined;
  const loading = (intent: string) => busyIntent === intent;
  const next = main ? pickingNextStep({ ...actions, pack: actions.pack && pack !== null }) : null;
  const takenByOther = state.taken !== null && state.packingStatus === "in_progress" && !actions.takenByMe;
  const beforeWaybill = state.stage === "before_waybill";
  const materialsList = pack?.materials.map((m) => t("packing.picking.pack.materialLine", { name: m.name, quantity: m.required })).join(", ") ?? "";
  const hidden = (intent: string) => <input type="hidden" name="intent" value={intent} />;

  return (
    <Stack gap={3}>
      <VisuallyHidden>{t("packing.picking.stepsLabel")}</VisuallyHidden>
      <Stack as="ol" gap={2}>
        <StepRow label={t("packing.picking.step.taken")} step={state.taken} />
        <StepRow label={t("packing.picking.step.picked")} step={state.picked} />
        <StepRow label={t("packing.picking.step.packed")} step={state.packed} />
      </Stack>

      {state.resetByShopifyAt ? <Banner tone="warning">{t("packing.picking.reset", { time: formatDateTime(state.resetByShopifyAt, locale) })}</Banner> : null}
      {takenByOther ? (
        <Banner tone="info">{t("packing.picking.takenByOther", { name: state.taken?.name ?? "—", time: formatDateTime(state.taken?.at ?? null, locale) })}</Banner>
      ) : null}
      {fetcher.state === "idle" && fetcher.data ? <ActionBanner data={fetcher.data} /> : null}

      {next === "take" ? (
        <fetcher.Form method="post" action={actionHref}>
          {hidden(PICKING_INTENTS.take)}
          <Button type="submit" variant="primary" fullWidth loading={loading(PICKING_INTENTS.take)} disabled={busy}>
            {t("packing.picking.btn.take")}
          </Button>
        </fetcher.Form>
      ) : next === "pick" ? (
        <fetcher.Form method="post" action={actionHref}>
          {hidden(PICKING_INTENTS.picked)}
          <Button type="submit" variant="primary" fullWidth loading={loading(PICKING_INTENTS.picked)} disabled={busy}>
            {t("packing.picking.btn.picked")}
          </Button>
        </fetcher.Form>
      ) : next === "pack" && pack ? (
        <fetcher.Form method="post" action={actionHref}>
          {hidden(PICKING_INTENTS.pack)}
          <input type="hidden" name="materialsKey" value={pack.materialsKey} />
          <ConfirmSubmitButton
            variant="primary"
            fullWidth
            disabled={busy}
            loading={loading(PICKING_INTENTS.pack)}
            title={t("packing.picking.pack.title", { number: state.orderNumber })}
            confirmLabel={t("packing.picking.btn.pack")}
            cancelLabel={t("common.cancel")}
            message={
              <Stack gap={2}>
                <Text>{pack.boxName ? t("packing.picking.pack.box", { box: pack.boxName }) : t("packing.picking.pack.noBox")}</Text>
                <Text weight="semibold">{materialsList ? t("packing.picking.pack.materials", { list: materialsList }) : t("packing.picking.pack.noMaterials")}</Text>
                {state.picked === null ? <Text>{t("packing.picking.pack.notPicked")}</Text> : null}
                {pack.weightNeeded ? <Banner tone="warning">{t("packing.picking.pack.weightNeeded")}</Banner> : null}
                {beforeWaybill ? (
                  <Text variant="body-sm" tone="subdued">
                    {t("packing.picking.pack.beforeWaybill")}
                  </Text>
                ) : null}
              </Stack>
            }
          >
            {t("packing.picking.btn.pack")}
          </ConfirmSubmitButton>
        </fetcher.Form>
      ) : null}

      {/* Другорядні дії: «Зібрано» (коли головна кнопка — інша), перехоплення (власник), відмова, розпакування. */}
      {(actions.pick && next !== "pick") || actions.takeOver || actions.release || actions.unpack ? (
        <Stack direction="horizontal" gap={2} wrap>
          {actions.pick && next !== "pick" ? (
            <fetcher.Form method="post" action={actionHref}>
              {hidden(PICKING_INTENTS.picked)}
              <Button type="submit" loading={loading(PICKING_INTENTS.picked)} disabled={busy}>
                {t("packing.picking.btn.picked")}
              </Button>
            </fetcher.Form>
          ) : null}
          {actions.takeOver ? (
            <fetcher.Form method="post" action={actionHref}>
              {hidden(PICKING_INTENTS.take)}
              <input type="hidden" name="takeOver" value="1" />
              <ConfirmSubmitButton
                disabled={busy}
                loading={loading(PICKING_INTENTS.take)}
                title={t("packing.picking.takeOver.title")}
                confirmLabel={t("packing.picking.btn.takeOver")}
                cancelLabel={t("common.cancel")}
                message={<Text>{t("packing.picking.takeOver.body", { name: state.taken?.name ?? "—" })}</Text>}
              >
                {t("packing.picking.btn.takeOver")}
              </ConfirmSubmitButton>
            </fetcher.Form>
          ) : null}
          {actions.release ? (
            <fetcher.Form method="post" action={actionHref}>
              {hidden(PICKING_INTENTS.release)}
              <ConfirmSubmitButton
                disabled={busy}
                loading={loading(PICKING_INTENTS.release)}
                title={t("packing.picking.release.title")}
                confirmLabel={t("packing.picking.btn.release")}
                cancelLabel={t("common.cancel")}
                message={<Text>{t("packing.picking.release.body")}</Text>}
              >
                {t("packing.picking.btn.release")}
              </ConfirmSubmitButton>
            </fetcher.Form>
          ) : null}
          {actions.unpack ? (
            <fetcher.Form method="post" action={actionHref}>
              {hidden(PICKING_INTENTS.unpack)}
              <ConfirmSubmitButton
                disabled={busy}
                loading={loading(PICKING_INTENTS.unpack)}
                title={t("packing.picking.unpack.title")}
                confirmLabel={t("packing.picking.btn.unpack")}
                cancelLabel={t("common.cancel")}
                message={<Text>{t("packing.picking.unpack.body")}</Text>}
              >
                {t("packing.picking.btn.unpack")}
              </ConfirmSubmitButton>
            </fetcher.Form>
          ) : null}
        </Stack>
      ) : null}

      {actions.report ? (
        <Disclosure summary={t("packing.picking.report.summary")}>
          <Stack gap={4}>
            <Text variant="caption" tone="subdued">
              {t("packing.picking.report.help")}
            </Text>
            <fetcher.Form method="post" action={actionHref}>
              {hidden(PICKING_INTENTS.missing)}
              <Stack gap={2}>
                <Select
                  id={`picking-missing-${state.orderId}`}
                  name="lineId"
                  label={t("packing.picking.missing.item")}
                  options={[
                    ...items.map((i) => ({ value: i.lineId, label: t("packing.picking.missing.option", { label: i.label, quantity: i.quantity }) })),
                    { value: "any", label: t("packing.picking.missing.any") },
                  ]}
                  defaultValue={items.length === 1 ? items[0]!.lineId : "any"}
                />
                <TextField
                  id={`picking-missing-note-${state.orderId}`}
                  name="note"
                  label={t("packing.picking.note")}
                  helpText={t("packing.picking.noteHelp", { max: MAX_PICKING_NOTE_LENGTH })}
                  multiline={2}
                  maxLength={MAX_PICKING_NOTE_LENGTH}
                />
                <div>
                  <Button type="submit" variant="critical" loading={loading(PICKING_INTENTS.missing)} disabled={busy}>
                    {t("packing.picking.missing.submit")}
                  </Button>
                </div>
              </Stack>
            </fetcher.Form>
            <fetcher.Form method="post" action={actionHref}>
              {hidden(PICKING_INTENTS.problem)}
              <Stack gap={2}>
                <Select
                  id={`picking-problem-${state.orderId}`}
                  name="reason"
                  label={t("packing.picking.problem.reason")}
                  options={PICKING_PROBLEM_REASONS.map((r) => ({ value: r, label: t(`packing.picking.reason.${r}`) }))}
                  defaultValue={PICKING_PROBLEM_REASONS[0]}
                />
                <TextField
                  id={`picking-problem-note-${state.orderId}`}
                  name="note"
                  label={t("packing.picking.note")}
                  helpText={t("packing.picking.noteHelp", { max: MAX_PICKING_NOTE_LENGTH })}
                  multiline={2}
                  maxLength={MAX_PICKING_NOTE_LENGTH}
                />
                <div>
                  <Button type="submit" loading={loading(PICKING_INTENTS.problem)} disabled={busy}>
                    {t("packing.picking.problem.submit")}
                  </Button>
                </div>
              </Stack>
            </fetcher.Form>
          </Stack>
        </Disclosure>
      ) : null}
    </Stack>
  );
}
