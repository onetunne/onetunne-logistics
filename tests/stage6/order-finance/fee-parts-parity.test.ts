/**
 * Етап 6, огляд CI2: складник «Комісії» визнаного замовлення ЗА ЧАСТИНАМИ (шлюз непокритих оплат × вид комісії) —
 * продукт (fee-coverage.ts uncoveredFeeGroups / feeKindRule / resolveFeeKind + components.ts feesComponent) проти
 * НЕЗАЛЕЖНОЇ еталонної моделі WP12a (reference/model/order-posting.ts feeParts) на випадкових наборах: оплати кількох
 * шлюзів (з рядками комісій і без, AUTHORIZATION → CAPTURE), правила кожного (шлюз, вид) (немає / відсоток + фіксована /
 * «без комісії»), частки сум періоду (категорія, шлюз), суми, що чекають перерахунку, ручні комісії замовлення за
 * категорією, позначка «Шлюз без комісії». Збігаються стан, основа, причина, «є прогноз» і Σ прогнозу (соті частки).
 */
import { describe, expect, it } from "vitest";
import type { FeeRuleLike } from "~/modules/expenses/fee-rules";
import { feesComponent } from "~/modules/order-finance/components";
import { FEE_KIND_CATEGORY, FEE_KINDS, feeKindRule, resolveFeeKind, uncoveredFeeGroups, type FeeGroupParts, type FeeKindSource, type FeeMoney } from "~/modules/order-finance/fee-coverage";
import { toMinor } from "~/lib/money";
import { cents, feeParts, type FeeRule, type RefFeeCategory, type RefFeeKind, type RefOrderFacts, type RefTransactionFact } from "../reference/model";

const GW = ["shopify_payments", "paypal", "stripe"] as const;
const DATE = "2026-10-05";

describe("fees by part (gateway × kind): product = independent reference model", () => {
  it("600 random orders: state, basis, reason, hasForecast and the counted forecast match", () => {
    let seed = 20261201;
    const r = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    let multiPart = 0;
    let ownerVsAwaiting = 0;
    for (let n = 0; n < 600; n++) {
      // Оплати (хоч одна SUCCESS SALE з ненульовою сумою — запасний шлях без оплат тут не перевіряється).
      const txs: RefTransactionFact[] = [{ id: "t0", kind: "SALE", status: "SUCCESS", amount: `${1 + Math.floor(r() * 300)}.00`, processedAt: "2026-10-05T07:00:00Z", gateway: pick(GW), fees: r() < 0.4 ? [{ id: "f0", amount: "1.20", currency: "EUR" }] : [] }];
      const extra = Math.floor(r() * 3);
      for (let i = 1; i <= extra; i++) {
        const kind = pick(["SALE", "CAPTURE", "AUTHORIZATION"] as const);
        const parent = kind === "CAPTURE" && r() < 0.5 ? txs[Math.floor(r() * txs.length)]!.id : null;
        txs.push({
          id: `t${i}`,
          kind,
          status: r() < 0.9 ? "SUCCESS" : "FAILURE",
          amount: `${1 + Math.floor(r() * 300)}.${r() < 0.5 ? "50" : "00"}`,
          processedAt: "2026-10-05T07:00:00Z",
          gateway: pick(GW),
          fees: r() < 0.35 ? [{ id: `f${i}`, amount: "0.90", currency: "EUR" }] : [],
          parentId: parent,
        });
      }
      // Правила (шлюз, вид).
      const feeRules: Array<{ gateway: string; kind: RefFeeKind; rule: FeeRule }> = [];
      const appRules: FeeRuleLike[] = [];
      for (const gateway of GW) {
        for (const kind of FEE_KINDS) {
          const x = r();
          if (x < 0.35) continue;
          const noFees = x < 0.45;
          const percentBp = noFees ? 0 : 50 + Math.floor(r() * 400);
          const fixed = !noFees && r() < 0.3 ? `0.${10 + Math.floor(r() * 80)}` : null;
          feeRules.push({ gateway, kind, rule: noFees ? { kind: "no_fees" } : { kind: "percent", percentBp, ...(fixed ? { fixed } : {}) } });
          appRules.push({ id: `${gateway}-${kind}`, gateway, kind, percentBp, fixedAmount: fixed, fixedCurrency: fixed ? "EUR" : null, noFees, appliesFrom: "2026-01-01", appliesTo: null });
        }
      }
      // Частки сум (категорія, шлюз), суми, що чекають, ручні комісії, позначка власника.
      const allocations: Array<{ category: RefFeeCategory; gateway: string }> = [];
      const awaiting: Array<{ category: RefFeeCategory; gateway: string }> = [];
      for (const gateway of GW) {
        for (const category of ["payment_fees", "platform_fees"] as const) {
          const x = r();
          if (x < 0.15) allocations.push({ category, gateway });
          else if (x < 0.27) awaiting.push({ category, gateway });
        }
      }
      const manual = (["payment_fees", "platform_fees"] as const).filter(() => r() < 0.12);
      const ownerZero = r() < 0.15;

      const o: RefOrderFacts = {
        id: `o${n}`,
        currency: "EUR",
        country: "DE",
        placedAt: "2026-10-05T07:00:00Z",
        sales: [],
        transactions: txs,
        valuations: [],
        lines: [],
        waybills: [],
        invoiceLines: [],
        feeRules,
        feeAllocations: allocations.map((a, i) => ({ expenseId: `e${i}`, amount: "1.00", currency: "EUR", knownAt: "2026-10-31T10:00:00Z", category: a.category, gateway: a.gateway })),
        feeAwaiting: awaiting,
        manualFeeCategories: [...manual],
        feesOwnerZero: ownerZero,
      };
      const shopifyFeeFacts = txs.filter((t) => t.status === "SUCCESS" && !t.test).reduce((a, t) => a + (t.fees ?? []).length, 0);
      const model = feeParts(o, txs, shopifyFeeFacts, () => true);

      // Продукт: ті самі факти через функції продукту.
      const appTx = txs.map((t) => ({ id: t.id, kind: t.kind, status: t.status, test: t.test ?? false, gateway: t.gateway, amount: t.amount, currency: "EUR", shopifyId: `gid://shopify/OrderTransaction/${t.id}`, parentShopifyId: t.parentId ? `gid://shopify/OrderTransaction/${t.parentId}` : null }));
      const appFees = txs.flatMap((t) => (t.fees ?? []).map(() => ({ transactionId: t.id, type: "payment", currency: "EUR" })));
      const g = uncoveredFeeGroups(appTx, appFees, { paymentGatewayNames: [txs[0]!.gateway], orderTotal: { amount: "100.00", currency: "EUR" } });
      const groups: FeeGroupParts[] = g.groups.map((grp) => {
        const kinds = {} as Record<RefFeeKind, FeeKindSource>;
        const coveredRuleLines: FeeMoney[] = [];
        for (const k of FEE_KINDS) {
          const category = FEE_KIND_CATEGORY[k];
          const covering = grp.gateway && allocations.some((a) => a.category === category && a.gateway === grp.gateway) ? "allocated" : grp.gateway && awaiting.some((a) => a.category === category && a.gateway === grp.gateway) ? "awaiting_reallocation" : null;
          kinds[k] = resolveFeeKind({ covering, manual: manual.includes(category), ownerZero, rule: feeKindRule(appRules, grp, k, DATE) });
        }
        return { gateway: grp.gateway, kinds, coveredRuleLines };
      });
      if (groups.length > 1 || groups.some((x) => FEE_KINDS.filter((k) => x.kinds[k].state !== "absent").length > 1)) multiPart++;
      if (ownerZero && g.groups.some((grp) => awaiting.some((a) => a.gateway === grp.gateway))) ownerVsAwaiting++;
      const app = feesComponent({
        state: "recognized",
        shopifyFees: appFees.map(() => ({ amount: "1.00", currency: "EUR" })),
        feesComplete: true,
        shopifyFacts: true,
        shopifyKnown: g.shopifyKnown,
        groups,
        manual: manual.length > 0,
        ownerZero,
      });
      const appForecast = app.value.hasForecast ? -app.forecasts.reduce((a, f) => a + toMinor(f.amount), 0n) : null;
      const modelForecast = model.forecastCents.length ? model.forecastCents[0]! : null;
      const ctx = JSON.stringify({ n, txs, feeRules, allocations, awaiting, manual, ownerZero, app: app.value, model: model.value, sources: model.sources });
      expect({ state: app.value.state, basis: app.value.basis, reason: app.value.reason, hasForecast: app.value.hasForecast }, ctx).toEqual({
        state: model.value.state,
        basis: model.value.basis,
        reason: model.value.reason,
        hasForecast: model.value.hasForecast,
      });
      expect(appForecast, ctx).toBe(modelForecast);
    }
    // Набір справді містить кілька частин на замовлення (кілька шлюзів / обидва види).
    expect(multiPart).toBeGreaterThan(100);
    // Порядок джерел перевірено й на конфліктах («Шлюз без комісії» проти суми, що чекає перерахунку).
    expect(ownerVsAwaiting).toBeGreaterThan(5);
    expect(cents("1.00")).toBe(100n);
  });
});
