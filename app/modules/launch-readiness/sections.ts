/**
 * «Готовність до запуску»: стани пунктів і розділи сторінки. Чистий модуль — його імпортує і сервер, і компонент.
 *
 * Сторінка — один короткий перелік: спершу те, що може вирішити лише людина, далі — чого чекаємо від Nova Post, останній
 * крок, необов'язкове й готове. «Чекаємо на Nova Post» ніколи не рахується як справа власника.
 */

/**
 * Стан пункту:
 * - todo — потрібна відповідь чи дія людини (лічильник «Головної»);
 * - api — відповіді ще не дала Nova Post: застосунок перевіряє сам;
 * - later — останній крок запуску, лише після вашого окремого дозволу (реальне створення накладних);
 * - optional — за бажанням: без цього накладні створюються;
 * - ok — готово;
 * - info — довідка (дія не потрібна);
 * - na — не стосується цього режиму (демо без Shopify і Nova Post).
 */
export const READINESS_STATES = ["todo", "api", "later", "optional", "ok", "info", "na"] as const;
export type ReadinessState = (typeof READINESS_STATES)[number];

/** Розділи сторінки в порядку показу. Заголовок — i18n `readiness.section.<розділ>`. */
export const READINESS_SECTIONS = ["decision", "waiting", "last", "optional", "done"] as const;
export type ReadinessSection = (typeof READINESS_SECTIONS)[number];

const SECTION_OF: Readonly<Record<ReadinessState, ReadinessSection>> = {
  todo: "decision",
  api: "waiting",
  later: "last",
  optional: "optional",
  ok: "done",
  info: "done",
  na: "done",
};

export const readinessSection = (state: ReadinessState): ReadinessSection => SECTION_OF[state];

/** Відповіді одним дотиком: пункт групи «Митниця» → intent сторінки «Налаштування» (confirmations.server.ts). */
export const READINESS_ANSWERS = { manufacturer: "confirmManufacturer", registrationAddress: "allowRegistrationAddress" } as const;
export type ReadinessAnswer = keyof typeof READINESS_ANSWERS;
