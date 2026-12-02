/**
 * Етап 7 (S7-4): /app/sidekick/shipment/:shipmentId — сторінка наміру Sidekick `application/shipment` / `edit`
 * (docs/stage7-design.md §6, §10). Лише вбудований застосунок (у демо маршруту немає — там немає App Bridge і Sidekick).
 *
 * Без дублювання логіки: сторінка показує НАЯВНУ картку замовлення (pages/order-detail.tsx — її loader, action і
 * компонент) для замовлення цього відправлення, з наявними кнопками підтвердження «Переоформити», «Скасувати й
 * виправити», «Звірити», «Оновити статус». Усі форми картки надсилаються на ЦЮ сторінку (шлях не змінюється — зміна
 * шляху тихо закрила б намір) і виконуються тією самою дією картки з тими самими перевірками дозволів на сервері.
 *
 * Зверху — панель Sidekick: що запропонував підготовчий інструмент `ot_shipment_stage_action` (лише підсвічує наявну
 * кнопку, нічого не натискає), відповідь наміру після дії людини (`response.ok({ shipmentId })` — лише внутрішній uuid)
 * або «Закрити без змін» (`response.closed()`).
 */
import { useCallback, useEffect, useState } from "react";
import { useActionData, useLoaderData, type ActionFunctionArgs, type LoaderFunctionArgs, type Params } from "react-router";
import { eq } from "drizzle-orm";
import { useSidekickT } from "~/components/ask-sidekick";
import { useCan } from "~/components/shell";
import { shipments } from "~/db/schema";
import { can } from "~/domain/permissions";
import { useSidekickIntent } from "~/hooks/use-sidekick-intent";
import { SHIPMENT_STAGE_TARGETS, useShipmentStageActionTool, type ShipmentStageAction } from "~/hooks/use-staging-tools";
import { useT } from "~/i18n";
import { getRequestContext } from "~/server/context.server";
import type { RequestContext } from "~/server/types";
import { Banner, Button, Stack, Text } from "~/ui";
import OrderDetailPage, { action as orderDetailAction, loader as orderDetailLoader } from "./order-detail";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function shipmentIdFrom(params: Params): string {
  const id = params.shipmentId ?? "";
  if (!UUID_RE.test(id)) throw new Response("Not Found", { status: 404 });
  return id.toLowerCase();
}

/**
 * Замовлення відправлення. Спершу дозвіл orders.view (той самий, що в картки) — без нього навіть існування
 * відправлення не розкривається.
 */
async function orderIdForShipment(ctx: RequestContext, params: Params): Promise<{ shipmentId: string; orderId: string }> {
  if (!can(ctx.actor, "orders.view")) throw new Response("Forbidden", { status: 403 });
  const shipmentId = shipmentIdFrom(params);
  const [row] = await ctx.db.select({ orderId: shipments.orderId }).from(shipments).where(eq(shipments.id, shipmentId)).limit(1);
  if (!row) throw new Response("Not Found", { status: 404 });
  return { shipmentId, orderId: row.orderId };
}

export async function loader(args: LoaderFunctionArgs) {
  const ctx = await getRequestContext(args.request);
  const { shipmentId, orderId } = await orderIdForShipment(ctx, args.params);
  const data = await orderDetailLoader({ ...args, params: { ...args.params, orderId } });
  const active = data.shipments.find((s) => s.active) ?? null;
  return {
    ...data,
    sidekick: {
      shipmentId,
      /** Відправлення з наміру ще активне (інакше — скасоване/замінене; показуємо поточний стан замовлення). */
      isActive: active?.id === shipmentId,
      activeShipmentId: active?.id ?? null,
    },
  };
}

/** Усі форми картки — та сама дія картки замовлення (ті самі перевірки дозволів і сервіси). */
export async function action(args: ActionFunctionArgs) {
  const ctx = await getRequestContext(args.request);
  const { orderId } = await orderIdForShipment(ctx, args.params);
  return orderDetailAction({ ...args, params: { ...args.params, orderId } });
}

// ---------------------------------------------------------------------------------------------------------------
// Клієнт: пошук і підсвічування наявної кнопки дії (нічого не натискає)
// ---------------------------------------------------------------------------------------------------------------

/** Кнопка наявної форми дії на картці (форма з прихованим полем intent; перша активна кнопка — тригер підтвердження). */
export function findStageButton(action: ShipmentStageAction, root: Pick<Document, "querySelector"> | null = typeof document === "undefined" ? null : document): HTMLElement | null {
  if (!root) return null;
  const input = root.querySelector(`form input[type="hidden"][name="intent"][value="${SHIPMENT_STAGE_TARGETS[action].intent}"]`);
  const form = input?.closest("form");
  return form?.querySelector<HTMLElement>("button:not([disabled])") ?? null;
}

/** Підсвітити кнопку й прокрутити до неї (фокус без натискання). Повертає скасування підсвічування. */
export function highlightStageButton(el: HTMLElement): () => void {
  const outline = el.style.outline;
  const offset = el.style.outlineOffset;
  el.style.outline = "3px solid var(--ot-color-focus)";
  el.style.outlineOffset = "2px";
  el.setAttribute("data-sidekick-staged", "");
  el.scrollIntoView?.({ block: "center", behavior: "smooth" });
  el.focus?.({ preventScroll: true });
  return () => {
    el.style.outline = outline;
    el.style.outlineOffset = offset;
    el.removeAttribute("data-sidekick-staged");
  };
}

/** Назва наявної кнопки картки для дії (ті самі ключі, що в pages/order-detail.tsx). */
const STAGE_BUTTON_LABEL: Readonly<Record<ShipmentStageAction, string>> = {
  cancel: "order.correct.button",
  reissue: "order.reissue.button",
  reconcile: "order.waybill.reconcile",
  refresh_tracking: "tracking.refresh.button",
};

type Data = Awaited<ReturnType<typeof loader>>;

function SidekickBar({ data, actionOk }: { data: Data; actionOk: boolean }) {
  const t = useT();
  const sk = useSidekickT();
  const can = useCan();
  const intent = useSidekickIntent();
  const [staged, setStaged] = useState<ShipmentStageAction | null>(null);

  useShipmentStageActionTool({
    can: (p) => can(p),
    available: (a) => Boolean(findStageButton(a)),
    onStage: setStaged,
  });

  // Підсвічування запропонованої кнопки; після оновлення даних картки (нова розмітка) — знову.
  useEffect(() => {
    if (!staged) return;
    const el = findStageButton(staged);
    return el ? highlightStageButton(el) : undefined;
  }, [staged, data]);

  const showButton = useCallback(() => {
    if (!staged) return;
    const el = findStageButton(staged);
    if (el) {
      el.scrollIntoView?.({ block: "center", behavior: "smooth" });
      el.focus?.({ preventScroll: true });
    }
  }, [staged]);

  const result = { shipmentId: data.sidekick.activeShipmentId ?? data.sidekick.shipmentId };
  return (
    <Banner tone="info" title={sk("sidekick.shipment.title", { number: data.order.orderNumber })}>
      <Stack gap={2}>
        <Text variant="body-sm">{sk("sidekick.shipment.intro")}</Text>
        {!data.sidekick.isActive ? <Text variant="body-sm">{sk("sidekick.shipment.notActive")}</Text> : null}
        {staged ? (
          <Stack direction="horizontal" gap={2} align="center">
            <Text variant="body-sm" weight="semibold">
              {sk("sidekick.shipment.staged", { action: sk(`sidekick.shipment.action.${staged}`), button: t(STAGE_BUTTON_LABEL[staged]) })}
            </Text>
            <Button size="sm" onClick={showButton}>
              {sk("sidekick.shipment.goTo")}
            </Button>
          </Stack>
        ) : null}
        {intent.phase === "pending" ? (
          <Stack gap={2}>
            {actionOk ? <Text variant="body-sm">{sk("sidekick.intent.doneHelp")}</Text> : null}
            <Stack direction="horizontal" gap={2}>
              {actionOk ? (
                <Button size="sm" variant="primary" onClick={() => void intent.complete(result)}>
                  {sk("sidekick.intent.done")}
                </Button>
              ) : null}
              <Button size="sm" onClick={() => void intent.close()}>
                {sk("sidekick.intent.close")}
              </Button>
            </Stack>
          </Stack>
        ) : null}
        {intent.phase === "answered" ? <Text variant="body-sm">{sk("sidekick.intent.answered")}</Text> : null}
        {intent.phase === "failed" ? (
          <Text variant="body-sm" tone="critical">
            {sk("sidekick.intent.failed")}
          </Text>
        ) : null}
      </Stack>
    </Banner>
  );
}

export default function SidekickShipmentPage() {
  const data = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  return (
    <Stack gap={4}>
      <div className="ot-page" data-sidekick-shipment={data.sidekick.shipmentId}>
        <SidekickBar data={data} actionOk={Boolean(actionData?.ok)} />
      </div>
      <OrderDetailPage />
    </Stack>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
