/**
 * Етап 6, WP11: ВИГАДАНІ фінансові властивості демо-даних (docs/stage6-design.md §19) — чисті дані й розрахунки, без БД.
 * Замовлення демо (demo-data.ts: DEMO_ORDERS, DEMO_SALES_HISTORY) НЕ змінюються: усе фінансове (шлюз оплати, знижка й
 * код, реферальний код, валюта покупця, податок у ціні, тестове, повернення, спір, «поза застосунком») задається тут за
 * НОМЕРОМ замовлення; seedDemoFinance (demo-finance.server.ts) записує це через ті самі сервіси, що й робочий режим.
 *
 * Усе вигадане й позначене «(демо)»: шлюзи «… (демо)», партнери «Демо-…», коди PART10 / MAX15 / maxride, номери накладних
 * тестового перевізника TEST00000009NN, рахунки DEMO-НП-<місяць>. Жодних реальних осіб, рахунків чи курсів НБУ.
 * Гроші — десяткові рядки, арифметика — BigInt (app/lib/money.ts), без float.
 */
import { fromMinor, toMinor } from "~/lib/money";
import { DEMO_ORDERS, DEMO_PRODUCTS, DEMO_SALES_HISTORY, type DemoOrderSeed, type DemoSalesHistorySeed } from "./demo-data";

/** Позначка демо в назвах, примітках і причинах. */
export const DEMO_MARK = "(демо)";

/** Валюта магазину демо (як демо-замовлення, §19 п. 1). */
export const DEMO_SHOP_CURRENCY = "EUR";

/** Демо-власник (той самий id, що й власник демо-режиму, server/context.server.ts). */
export const DEMO_OWNER_ID = "demo-owner";

// ---------------------------------------------------------------------------------------------------------------
// Шлюзи й правила комісій (§19 п. 3)
// ---------------------------------------------------------------------------------------------------------------

export const DEMO_GATEWAYS = {
  shopify_payments: "Shopify Payments (демо)",
  paypal: "PayPal (демо)",
  bank: "Банківський переказ (демо)",
} as const;
export type DemoGatewayKey = keyof typeof DEMO_GATEWAYS;

/** Вигадані комісії Shopify Payments (факт — рядки TransactionFee): 2,9 % + 0,30 EUR. */
export const DEMO_SHOPIFY_PAYMENTS_FEE = { percentBp: 290n, fixed: "0.30", currency: "EUR" } as const;

/** Правила комісій шлюзів (сервіс saveFeeRule): PayPal — прогноз; банк — «без комісії»; платформа за сторонній шлюз. */
export interface DemoFeeRuleSeed {
  key: string;
  gateway: DemoGatewayKey;
  kind: "payment" | "platform";
  percent: string;
  fixedAmount: string | null;
  fixedCurrency: string | null;
  noFees: boolean;
  reason: string;
}

export const DEMO_FEE_RULES: readonly DemoFeeRuleSeed[] = [
  { key: "paypal-payment", gateway: "paypal", kind: "payment", percent: "3,4", fixedAmount: "0,35", fixedCurrency: "EUR", noFees: false, reason: "(демо) PayPal — 3,4 % + 0,35 EUR" },
  { key: "bank-payment", gateway: "bank", kind: "payment", percent: "0", fixedAmount: null, fixedCurrency: null, noFees: true, reason: "(демо) Банківський переказ — без комісії" },
  {
    key: "paypal-platform",
    gateway: "paypal",
    kind: "platform",
    percent: "2",
    fixedAmount: null,
    fixedCurrency: null,
    noFees: false,
    reason: "(демо) Shopify — комісія за сторонній шлюз 2,00 %",
  },
];

/** Правила діють з цього дня тому (раніше за всю демо-історію). */
export const DEMO_FEE_RULES_DAYS_BACK = 120;

// ---------------------------------------------------------------------------------------------------------------
// Ручна собівартість (§19 п. 4)
// ---------------------------------------------------------------------------------------------------------------

export interface DemoManualCostSeed {
  key: string;
  /** SKU демо-варіантів (DEMO_PRODUCTS). */
  skus: readonly string[];
  unitCost: string;
  /**
   * `days` — від цього дня тому; `month2` — з першого дня позаминулого місяця (відхилення S2: собівартість, відома
   * з місяця, який буде закрито — docs/stage6-design.md §21.5 «Відхилення кроку S2 (WP11a)»).
   */
  from: { days: number } | "month2";
  note: string;
}

export const DEMO_MANUAL_COSTS: readonly DemoManualCostSeed[] = [
  { key: "holders", skus: ["OT-PH-BLK", "OT-PH-WHT"], unitCost: "210.00", from: { days: 120 }, note: "(демо) тримачі" },
  { key: "fenders", skus: ["OT-FK-X", "OT-FK-S"], unitCost: "300.00", from: { days: 120 }, note: "(демо) крила" },
  { key: "grips", skus: ["OT-GR-BLK", "OT-GR-GRY"], unitCost: "95.00", from: { days: 120 }, note: "(демо) грипси" },
  { key: "bag", skus: ["OT-BG-BLK"], unitCost: "260.00", from: { days: 120 }, note: "(демо) сумка" },
  // Покришка («Прогноз» з останньої партії до цієї дати) і ліхтар («Немає даних» до цієї дати): лише з позаминулого місяця.
  { key: "tire", skus: ["OT-TR-1025"], unitCost: "240.00", from: "month2", note: "(демо) покришка — собівартість відома з місяця, що закривається" },
  { key: "light", skus: ["OT-LT-STD"], unitCost: "180.00", from: "month2", note: "(демо) ліхтар — собівартість відома з місяця, що закривається" },
];
export const DEMO_MANUAL_COST_CURRENCY = "UAH";

// ---------------------------------------------------------------------------------------------------------------
// Фінансові властивості замовлень за номером (§19 п. 5)
// ---------------------------------------------------------------------------------------------------------------

export interface DemoOrderFinance {
  gateway: DemoGatewayKey;
  /** Код знижки й відсоток (ціни зі знижкою записуються в позиції). */
  discount?: { code: "PART10" | "MAX15"; percent: number };
  /** Реферальний код (customerJourneySummary). */
  referral?: "maxride";
  /** Валюта покупця (presentment) — GBP. */
  presentmentGbp?: boolean;
  /** Ціни з податком (DE 19 %). */
  taxIncludedPercent?: number;
  /** Тестове замовлення Shopify (Order.test). */
  test?: boolean;
  /** Відправлено поза застосунком без трек-номера (немає накладної). */
  shippedOutside?: boolean;
  /** Пройшло склад застосунку (списання consume_sale при передачі). */
  warehouseProcessed?: boolean;
  /** DDP (мито платить компанія). */
  ddp?: boolean;
  /** Часткове повернення: SKU, кількість, днів після доставки, придатне (надходження на склад). */
  partialReturn?: { sku: string; quantity: number; daysAfterDelivery: number };
  /** Повне повернення коштів ПІСЛЯ виплати партнеру (від'ємний баланс партнера). */
  fullRefundAfterPayout?: boolean;
  /** Повне повернення коштів до відвантаження (скасоване, не визнається). */
  fullRefundBeforeShipment?: boolean;
  /** Програний спір: сума брутто, повернено, комісія — вносить власник вручну (§8.2). */
  lostDispute?: { amount: string; recovered: string; fee: string; currency: string; decidedDaysAfterHandover: number };
  /** Подія «невдала спроба доставки» в історії відстеження (стан замовлення «Проблема з доставкою» в минулому). */
  deliveryProblem?: boolean;
  /** Код тестового перевізника TEST-RETURN («Повернення (замовив відправник)») — підказка розділу «Повернення». */
  carrierReturnCode?: boolean;
  /** Перша накладна скасована, діє друга (покоління 2). */
  cancelledFirstWaybill?: boolean;
  /** Рядок рахунку з платною вагою понад розрахункову (weight_mismatch). */
  invoiceWeightMismatch?: boolean;
  /** Рядок рахунку понад поріг (amount_vs_forecast). */
  invoiceOverForecast?: boolean;
}

/** Фінансові властивості кожного демо-замовлення (номер → властивості). Замовлення без запису — без фактів Shopify. */
export const DEMO_ORDER_FINANCE: Readonly<Record<string, DemoOrderFinance>> = {
  // Історія продажів (DEMO_SALES_HISTORY), 85 … 6 днів тому.
  "#0978": { gateway: "shopify_payments", presentmentGbp: true },
  "#0979": { gateway: "paypal" },
  "#0980": { gateway: "shopify_payments", discount: { code: "PART10", percent: 10 }, fullRefundAfterPayout: true },
  "#0981": { gateway: "bank" },
  "#0982": { gateway: "shopify_payments", presentmentGbp: true, cancelledFirstWaybill: true },
  "#0983": { gateway: "paypal", deliveryProblem: true, invoiceOverForecast: true },
  "#0984": {
    gateway: "shopify_payments",
    lostDispute: { amount: "39.00", recovered: "0.00", fee: "15.00", currency: "EUR", decidedDaysAfterHandover: 25 },
  },
  "#0985": { gateway: "shopify_payments", taxIncludedPercent: 19, ddp: true },
  "#0986": { gateway: "shopify_payments", referral: "maxride", invoiceWeightMismatch: true },
  "#0987": { gateway: "paypal", discount: { code: "MAX15", percent: 15 }, deliveryProblem: true },
  "#0988": { gateway: "shopify_payments", partialReturn: { sku: "OT-FK-S", quantity: 1, daysAfterDelivery: 6 } },
  "#0989": { gateway: "shopify_payments", test: true, warehouseProcessed: true },
  "#0990": { gateway: "paypal", referral: "maxride" },
  "#0991": { gateway: "shopify_payments", shippedOutside: true },
  "#0992": { gateway: "shopify_payments", discount: { code: "MAX15", percent: 15 } },
  "#0993": { gateway: "bank", carrierReturnCode: true },
  "#0994": { gateway: "shopify_payments", discount: { code: "PART10", percent: 10 } },
  "#0995": { gateway: "paypal", warehouseProcessed: true },
  // Сценарні замовлення (DEMO_ORDERS).
  "#0996": { gateway: "shopify_payments", fullRefundBeforeShipment: true },
  "#0997": { gateway: "shopify_payments" },
  "#0998": { gateway: "paypal" },
  "#1001": { gateway: "shopify_payments" },
  "#1002": { gateway: "paypal" },
  "#1003": { gateway: "shopify_payments" },
  "#1004": { gateway: "shopify_payments" },
  "#1005": { gateway: "shopify_payments" },
  "#1006": { gateway: "paypal" },
  "#1007": { gateway: "shopify_payments" },
  "#1008": { gateway: "bank" },
  "#1009": { gateway: "shopify_payments" },
  "#1010": { gateway: "shopify_payments" },
  "#1011": { gateway: "shopify_payments" },
  "#1012": { gateway: "shopify_payments" },
  "#1013": { gateway: "shopify_payments" },
};

/** Вигаданий курс валюти покупця: GBP за 1 EUR (лише для presentment-сум продажів і транзакцій). */
export const DEMO_GBP_PER_EUR = "0.8600";

/** Демо-замовлення історії (номер → сід). */
export const HISTORY_BY_NUMBER: ReadonlyMap<string, DemoSalesHistorySeed> = new Map(DEMO_SALES_HISTORY.map((h) => [h.number, h]));
export const SCENARIO_BY_NUMBER: ReadonlyMap<string, DemoOrderSeed> = new Map(DEMO_ORDERS.map((o) => [o.number, o]));

const VARIANTS = new Map(DEMO_PRODUCTS.flatMap((p) => p.variants.map((v) => [v.key, v] as const)));
export const variantByKey = (key: string) => VARIANTS.get(key);
export const variantBySku = (sku: string) => [...VARIANTS.values()].find((v) => v.sku === sku);

// ---------------------------------------------------------------------------------------------------------------
// Гроші замовлення (знижка, податок, валюта покупця) — чисті розрахунки
// ---------------------------------------------------------------------------------------------------------------

/** Половина від нуля: a × num / den. */
function mulDiv(a: bigint, num: bigint, den: bigint): bigint {
  const sign = a < 0n ? -1n : 1n;
  const x = (sign * a * num * 2n + den) / (2n * den);
  return sign * x;
}

/** Ціна одиниці після знижки (відсоток, до копійки, половина від нуля). */
export function discountedUnitPrice(price: string, percent: number | undefined): string {
  if (!percent) return price;
  return fromMinor(mulDiv(toMinor(price), BigInt(100 - percent), 100n));
}

export interface DemoMoneyLine {
  /** Ключ варіанта DEMO_PRODUCTS. */
  variant: string;
  quantity: number;
  unitPrice: string;
  discountedUnitPrice: string;
  /** Σ після знижки (з податком, якщо ціни з податком). */
  total: string;
  /** Знижка до податку (додатна) або "0.00". */
  discount: string;
  /** Податок у total ("0.00" — без податку). */
  tax: string;
}

export interface DemoOrderMoney {
  lines: DemoMoneyLine[];
  subtotal: string;
  shipping: string;
  total: string;
  tax: string;
  /** GBP-сума для presentment (null — валюта покупця = EUR). */
  presentment: (amount: string) => string | null;
}

/** Гроші замовлення за демо-сідом і фінансовими властивостями (детерміновано). */
export function demoOrderMoney(items: ReadonlyArray<{ variant: string; quantity: number }>, shippingPaid: string, fin: DemoOrderFinance | undefined): DemoOrderMoney {
  const lines: DemoMoneyLine[] = items.map((i) => {
    const v = VARIANTS.get(i.variant);
    if (!v) throw new Error(`unknown demo variant ${i.variant}`);
    const unit = discountedUnitPrice(v.price, fin?.discount?.percent);
    const total = toMinor(unit) * BigInt(i.quantity);
    const full = toMinor(v.price) * BigInt(i.quantity);
    const tax = fin?.taxIncludedPercent ? mulDiv(total, BigInt(fin.taxIncludedPercent), BigInt(100 + fin.taxIncludedPercent)) : 0n;
    return {
      variant: i.variant,
      quantity: i.quantity,
      unitPrice: v.price,
      discountedUnitPrice: unit,
      total: fromMinor(total),
      discount: fromMinor(full - total),
      tax: fromMinor(tax),
    };
  });
  const subtotal = lines.reduce((s, l) => s + toMinor(l.total), 0n);
  const tax = lines.reduce((s, l) => s + toMinor(l.tax), 0n);
  const rate4 = BigInt(DEMO_GBP_PER_EUR.replace(".", ""));
  return {
    lines,
    subtotal: fromMinor(subtotal),
    shipping: shippingPaid,
    total: fromMinor(subtotal + toMinor(shippingPaid)),
    tax: fromMinor(tax),
    presentment: (amount: string) => (fin?.presentmentGbp ? fromMinor(mulDiv(toMinor(amount), rate4, 10_000n)) : null),
  };
}

/** Вигадана комісія Shopify Payments: 2,9 % + 0,30 EUR від суми оплати. */
export function shopifyPaymentsFee(amount: string): string {
  return fromMinor(mulDiv(toMinor(amount), DEMO_SHOPIFY_PAYMENTS_FEE.percentBp, 10_000n) + toMinor(DEMO_SHOPIFY_PAYMENTS_FEE.fixed));
}

/** Прогноз правила PayPal (3,4 % + 0,35 EUR) — для вигаданої суми періоду PayPal (трохи більша за прогноз). */
export function paypalRuleFee(amount: string): string {
  return fromMinor(mulDiv(toMinor(amount), 340n, 10_000n) + toMinor("0.35"));
}

/** Комісія Shopify за сторонній шлюз (2,00 %). */
export function platformThirdPartyFee(amount: string): string {
  return fromMinor(mulDiv(toMinor(amount), 200n, 10_000n));
}

// ---------------------------------------------------------------------------------------------------------------
// Демо-відправлення історії (§19 п. 7)
// ---------------------------------------------------------------------------------------------------------------

/** Днів доставки від передачі за країною (вигадані). */
export const DEMO_DELIVERY_DAYS: Readonly<Record<string, number>> = { PL: 5, DE: 6, FR: 6, GB: 7, US: 8, CA: 8, AU: 9 };

/** Номер накладної тестового перевізника для замовлення історії: TEST00000009NN (#0978 → TEST0000000978). */
export function demoWaybillNumber(orderNumber: string, generation = 1): string {
  const digits = orderNumber.replace(/\D/g, "").padStart(4, "0");
  return generation === 1 ? `TEST000000${digits}` : `TEST00000${generation - 1}${digits}`;
}

/** Платна вага посилки (г): Σ ваги товарів + 200 г упаковки, вгору до 100 г. */
export function demoParcelWeightGrams(items: ReadonlyArray<{ variant: string; quantity: number }>): number {
  const goods = items.reduce((s, i) => s + (VARIANTS.get(i.variant)?.weightGrams ?? 0) * i.quantity, 0);
  return Math.ceil((goods + 200) / 100) * 100;
}

// ---------------------------------------------------------------------------------------------------------------
// Таблиця прогнозу доставки власника (прогноз №3, UAH) — для замовлень без накладної (§19 п. 5, «Попередньо»)
// ---------------------------------------------------------------------------------------------------------------

export const DEMO_SHIPPING_TABLE: ReadonlyArray<{ country: string; amount: string; currency: string }> = [
  { country: "AU", amount: "610.00", currency: "UAH" },
  { country: "CA", amount: "520.00", currency: "UAH" },
  { country: "DE", amount: "380.00", currency: "UAH" },
  { country: "FR", amount: "400.00", currency: "UAH" },
  { country: "GB", amount: "420.00", currency: "UAH" },
  { country: "PL", amount: "330.00", currency: "UAH" },
  { country: "US", amount: "520.00", currency: "UAH" },
];

// ---------------------------------------------------------------------------------------------------------------
// Демо-партія в EUR (§19 п. 8): конвертація за курсом дати надходження; ціну змінено після продажу 40 % одиниць
// ---------------------------------------------------------------------------------------------------------------

export const DEMO_EUR_BATCH = {
  title: "(демо) Сумка Mini — пробна партія в EUR",
  note: "DEMO · фінанси: партія в EUR",
  manufacturer: "Демо-виробник EU",
  sku: "OT-BG-BLK",
  quantity: 5,
  unitCost: "5.40",
  extraCost: "2.00",
  currency: "EUR",
  createdDaysAgo: 24,
  startedDaysAgo: 22,
  readyDaysAgo: 15,
  receivedDaysAgo: 14,
  closeDaysAgo: 13,
  /** Нова ціна одиниці (власник уточнив рахунок виробника) — після продажу 2 з 5 одиниць (40 %, замовлення #0995). */
  revisedUnitCost: "5.90",
} as const;

/** Пошкоджена на складі й відремонтована одиниця (inventory_gain): SKU, днів тому позначено / відремонтовано. */
export const DEMO_REPAIR = { sku: "OT-GR-BLK", markedDaysAgo: 15, repairedDaysAgo: 12 } as const;

// ---------------------------------------------------------------------------------------------------------------
// Партнери (§19 п. 11)
// ---------------------------------------------------------------------------------------------------------------

export const DEMO_PARTNERS = [
  {
    key: "A",
    displayName: "Демо-партнер А",
    kind: "partner",
    rateBp: 1000,
    holdDays: 30,
    codes: [{ source: "discount_code", code: "PART10" }],
    note: "(демо) вигаданий партнер",
  },
  {
    key: "B",
    displayName: "Блогер-демо Б",
    kind: "blogger",
    rateBp: 800,
    holdDays: 30,
    codes: [
      { source: "referral", code: "maxride" },
      { source: "discount_code", code: "MAX15" },
    ],
    note: "(демо) вигаданий блогер",
  },
] as const;

/** Фіксована оплата блогеру Б (partner_fixed_fee). */
export const DEMO_PARTNER_FIXED_FEE = { amount: "1 500,00", currency: "UAH", description: "(демо) фіксована оплата за огляд" } as const;

// ---------------------------------------------------------------------------------------------------------------
// Витрати (§19 п. 10) і обмін валюти (§19 п. 12)
// ---------------------------------------------------------------------------------------------------------------

export const DEMO_ADS = [
  { key: "meta", channel: "meta", amount: "6 000,00", description: "(демо) Реклама Meta" },
  { key: "google", channel: "google", amount: "2 500,00", description: "(демо) Реклама Google" },
] as const;
export const DEMO_SHOPIFY_PLAN = { amount: "39,00", currency: "USD", description: "(демо) Тариф Shopify" } as const;
export const DEMO_BANK_FEE = { amount: "180,00", currency: "UAH", description: "(демо) Банківська комісія за обслуговування" } as const;
export const DEMO_SERVICES = { amount: "300,00", currency: "UAH", description: "(демо) Послуги (хмарне сховище, бухгалтерія)" } as const;
export const DEMO_SINGLE_TAX = { amount: "1 760,00", currency: "UAH", description: "Єдиний податок (демо)" } as const;
export const DEMO_PACKAGING_TOTAL = { amount: "640,00", currency: "UAH", description: "(демо) Пакувальні матеріали — загальна сума за місяць" } as const;
/** Сума PayPal за минулі місяці більша за прогноз правила на цю частку (‰). */
export const DEMO_PAYPAL_SUM_EXTRA_PERMILLE = 30n;

export const DEMO_FX_EXCHANGE = { daysAgo: 20, sold: "1000.00", soldCurrency: "EUR", boughtCurrency: "UAH", lossPermille: 15n } as const;

// ---------------------------------------------------------------------------------------------------------------
// Рахунок перевізника (§19 п. 9)
// ---------------------------------------------------------------------------------------------------------------

/** Відхилення суми рядка від розрахунку перевізника (‰) — детерміновано за номером, у межах ±10 %. */
export function invoiceVariancePermille(orderNumber: string): bigint {
  const n = Number(orderNumber.replace(/\D/g, ""));
  return BigInt(((n * 37) % 21) - 10) * 10n;
}

/** Рядок понад поріг (amount_vs_forecast): +40 % до розрахунку перевізника. */
export const DEMO_OVER_FORECAST_PERMILLE = 400n;
/** Платна вага понад розрахункову (weight_mismatch), г. */
export const DEMO_EXTRA_BILLED_GRAMS = 800;
export const DEMO_DUTY = { amount: "612.40", service: "Мито й податки (DDP)" } as const;
export const DEMO_STORAGE = { amount: "85.00", service: "Зберігання на складі перевізника" } as const;
export const DEMO_UNMATCHED = { waybill: "TEST9999999999", amount: "264.00", weightGrams: 900 } as const;

/** Сума рядка рахунку (UAH) для розрахунку перевізника. */
export function invoiceLineAmount(estimate: string, orderNumber: string, fin: DemoOrderFinance | undefined): string {
  const permille = fin?.invoiceOverForecast ? DEMO_OVER_FORECAST_PERMILLE : invoiceVariancePermille(orderNumber);
  return fromMinor(mulDiv(toMinor(estimate), 1000n + permille, 1000n));
}
