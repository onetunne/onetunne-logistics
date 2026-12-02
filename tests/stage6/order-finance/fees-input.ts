/**
 * Тести складника «Комісії» (components.ts feesComponent): вхід ОДНІЄЇ невідомої частини, як до огляду CI2 (правило
 * шлюзу / покриття сумою / ручна / позначка власника для оплат без рядків Shopify) → вхід за частинами (шлюз, вид)
 * через ті самі функції продукту (fee-coverage.ts resolveFeeKind). Вид `payment` — правило й сума періоду; вид
 * `platform` правила не має (як у фікстурах, де власник задав лише платіжну комісію шлюзу).
 */
import type { OrderFinanceState } from "~/domain/finance";
import type { FeesInput, Money } from "~/modules/order-finance/components";
import { resolveFeeKind, type FeeGroupParts, type FeeKindRule } from "~/modules/order-finance/fee-coverage";

export interface OneGatewayFees {
  state: OrderFinanceState;
  shopifyFees: Money[];
  feesComplete: boolean;
  shopifyFacts: boolean;
  manual: boolean;
  covering: "allocated" | "awaiting_reallocation" | null;
  ownerZero: boolean;
  rule: { state: "none" } | { state: "zero_confirmed" } | { state: "forecast"; lines: Money[] };
  /** Є відома частина з рядків Shopify (типово — є комісії Shopify). */
  knownFees?: boolean;
  /** Оплат без рядків (типово: 0, якщо відома частина є; інакше 1). */
  uncoveredPayments?: number;
  reconciliationPartial?: boolean;
  pendingManual?: Money[];
  staleShare?: boolean;
}

const ruleOf = (r: OneGatewayFees["rule"]): FeeKindRule => (r.state === "none" ? { state: "absent" } : r.state === "zero_confirmed" ? { state: "zero" } : { state: "forecast", lines: r.lines });

/** Одна група непокритих оплат («paypal») — або жодної, коли всі оплати покриті рядками Shopify. */
export function oneGatewayFees(i: OneGatewayFees): FeesInput {
  const shopifyKnown = i.knownFees ?? i.shopifyFees.length > 0;
  const uncovered = i.uncoveredPayments ?? (shopifyKnown ? 0 : 1);
  const rule = ruleOf(i.rule);
  const payment = resolveFeeKind({ covering: i.covering, manual: i.manual, ownerZero: i.ownerZero, rule });
  const platform = resolveFeeKind({ covering: null, manual: i.manual, ownerZero: i.ownerZero, rule: { state: "absent" } });
  const groups: FeeGroupParts[] =
    shopifyKnown && uncovered === 0
      ? []
      : [{ gateway: "paypal", kinds: { payment, platform }, coveredRuleLines: (payment.state === "allocated" || payment.state === "awaiting") && rule.state === "forecast" ? rule.lines : [] }];
  return {
    state: i.state,
    shopifyFees: i.shopifyFees,
    feesComplete: i.feesComplete,
    shopifyFacts: i.shopifyFacts,
    shopifyKnown,
    groups,
    manual: i.manual,
    ownerZero: i.ownerZero,
    ...(i.staleShare !== undefined ? { staleShare: i.staleShare } : {}),
    ...(i.reconciliationPartial !== undefined ? { reconciliationPartial: i.reconciliationPartial } : {}),
    ...(i.pendingManual !== undefined ? { pendingManual: i.pendingManual } : {}),
  };
}
