import type { Permission } from "./permissions";

/**
 * 19 розділів інтерфейсу. implemented=false → сторінка «Заплановано» без складної логіки (у меню не показується).
 * Меню — buildNavEntries нижче: шість основних розділів + «Інше».
 */
export interface SectionDef {
  key: string;
  /** Шлях відносно basePath ("" — головна). */
  path: string;
  implemented: boolean;
  /** Етап, на якому розділ буде реалізовано повністю. */
  stage: number;
  /** Потрібний дозвіл для перегляду. */
  permission?: Permission;
  /**
   * Уже реалізована частина в іншому розділі, на яку веде сторінка «Заплановано» (напр. «Аналітика» етапу 6 →
   * «Склад» → «Аналітика» етапу 5). Показується лише з дозволом `permission`.
   */
  related?: { path: string; labelKey: string; descriptionKey: string; permission?: Permission };
  /**
   * Пункт меню веде одразу на `related` (з дозволом related.permission) і стоїть серед реалізованих розділів: розділ ще
   * заплановано, але його готову частину видно з меню без проміжної сторінки. Сторінка «Заплановано» лишається за
   * прямим шляхом (опис решти розділу); без дозволу — звичайний запланований пункт.
   */
  navToRelated?: boolean;
  /**
   * Етап 6: реалізований розділ із дозволом `permission`; користувач БЕЗ нього, але з related.permission бачить пункт меню,
   * що веде на `related` (звичайний, не запланований пункт). Напр. «Аналітика»: власник (finance.view) — аналітика
   * бізнесу; працівник із warehouse.view — аналітика складу (як в етапі 5); без обох — пункту немає (sectionVisible).
   * Прямий шлях розділу для такого користувача — переадресація на related або 403 (сторінка розділу).
   */
  fallbackToRelated?: boolean;
}

export const SECTIONS: readonly SectionDef[] = [
  { key: "dashboard", path: "", implemented: true, stage: 1 },
  { key: "orders", path: "orders", implemented: true, stage: 2, permission: "orders.view" },
  { key: "products", path: "products", implemented: true, stage: 3, permission: "orders.view" },
  { key: "waybills", path: "waybills", implemented: true, stage: 3, permission: "orders.view" },
  { key: "shipping", path: "shipping", implemented: false, stage: 3 },
  { key: "picking", path: "picking", implemented: true, stage: 5, permission: "packing.perform" },
  { key: "tracking", path: "tracking", implemented: false, stage: 3 },
  { key: "problems", path: "problems", implemented: true, stage: 4, permission: "problems.view" },
  // Етап 6: «Повернення» — orders.view (суми — лише власнику, finance.view).
  { key: "returns", path: "returns", implemented: true, stage: 6, permission: "orders.view" },
  { key: "warehouse", path: "warehouse", implemented: true, stage: 5, permission: "warehouse.view" },
  { key: "production", path: "production", implemented: true, stage: 5, permission: "warehouse.view" },
  // Етап 6: «Фінанси» — лише власник (finance.view; сервіси — ще й роль owner).
  { key: "finance", path: "finance", implemented: true, stage: 6, permission: "finance.view" },
  {
    key: "analytics",
    path: "analytics",
    implemented: true,
    stage: 6,
    // Етап 6: аналітика бізнесу — лише власник; працівник із warehouse.view — аналітика складу (fallbackToRelated).
    permission: "finance.view",
    related: {
      path: "warehouse/analytics",
      labelKey: "warehouseAnalytics.planned.link",
      descriptionKey: "warehouseAnalytics.planned.description",
      permission: "warehouse.view",
    },
    fallbackToRelated: true,
  },
  { key: "assistant", path: "assistant", implemented: false, stage: 7 },
  { key: "development", path: "development", implemented: false, stage: 9 },
  { key: "countryRules", path: "country-rules", implemented: true, stage: 4, permission: "orders.view" },
  { key: "staff", path: "staff", implemented: true, stage: 2 },
  // Етап 8: «Telegram» — кожен користувач прив'язує свій Telegram і налаштовує сповіщення; керування ботом — лише власник
  // (сервер сторінки app/pages/telegram.tsx).
  { key: "telegram", path: "telegram", implemented: true, stage: 8 },
  { key: "settings", path: "settings", implemented: true, stage: 1, permission: "settings.view" },
];

export const PLANNED_SECTION_PATHS = SECTIONS.filter((s) => !s.implemented).map((s) => s.path);

export function sectionByPath(path: string): SectionDef | undefined {
  return SECTIONS.find((s) => s.path === path);
}

export function sectionHref(basePath: string, section: Pick<SectionDef, "path">): string {
  return section.path ? `${basePath}/${section.path}` : basePath;
}

/** Куди веде пункт меню розділу для користувача з цими дозволами і чи показувати його як запланований. */
export interface NavTarget {
  /** Шлях відносно basePath. */
  path: string;
  planned: boolean;
}

export function navTarget(section: SectionDef, can: (permission: Permission) => boolean): NavTarget {
  const related = section.related;
  const relatedAllowed = Boolean(related && (!related.permission || can(related.permission)));
  if (section.fallbackToRelated && section.permission && !can(section.permission) && relatedAllowed) {
    return { path: related!.path, planned: false };
  }
  if (!section.implemented && section.navToRelated && relatedAllowed) {
    return { path: related!.path, planned: false };
  }
  return { path: section.path, planned: !section.implemented };
}

/**
 * Чи бачить користувач пункт меню розділу: без `permission` — так; з ним — за дозволом; розділ із fallbackToRelated —
 * також із дозволом related (пункт веде на related, navTarget). Одне правило для даних оболонки (server/shell.server.ts).
 */
export function sectionVisible(section: SectionDef, can: (permission: Permission) => boolean): boolean {
  if (!section.permission || can(section.permission)) return true;
  const related = section.related;
  return Boolean(section.fallbackToRelated && related && (!related.permission || can(related.permission)));
}

/**
 * Пункт меню розділу (href з basePath + planned) — одне правило для даних оболонки (server/shell.server.ts →
 * вбудоване меню Shopify Admin NavMenu) і макета (components/layout.tsx). Ідемпотентне: для пункту, що вже веде на
 * related, результат той самий.
 */
export function navLink(basePath: string, section: SectionDef, can: (permission: Permission) => boolean): { href: string; planned: boolean } {
  const target = navTarget(section, can);
  return { href: sectionHref(basePath, target), planned: target.planned };
}

// ---------------------------------------------------------------------------------------------------------------------
// Меню: шість основних розділів + «Інше» (вимога власника: компактно, зручно з iPhone; другорядне — в окремому меню)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Шість основних розділів у порядку меню: Головна, Замовлення, Накладні, Склад, Проблеми, Налаштування. Решта
 * реалізованих розділів — група «Інше» (бічна панель, аркуш «Ще» на телефоні, сторінка /more). Заплановані
 * (implemented: false) у меню не показуються; їхні прямі шляхи працюють, як і раніше (сторінка «Заплановано»).
 */
export const MAIN_SECTION_KEYS = ["dashboard", "orders", "waybills", "warehouse", "problems", "settings"] as const;

/**
 * «Комплектація» (черга пакування) — робоча частина «Складу»: з warehouse.view вхід у шапці сторінки складу, а «Склад»
 * у меню активний і на сторінках комплектації. Без warehouse.view (лише packing.perform) — окремий основний пункт
 * одразу після місця «Складу».
 */
export const PICKING_SECTION_KEY = "picking";

/** Основні розділи, які на телефоні (≤ 768 px) живуть в аркуші «Ще», а не в нижній панелі. */
export const PHONE_SHEET_SECTION_KEYS: readonly string[] = ["settings"];

/** Сторінка «Інше» зі списком другорядних модулів (шлях відносно basePath; не розділ SECTIONS). */
export const MORE_PATH = "more";

export type NavGroup = "main" | "more";

/** Пункт меню для користувача (дані оболонки, вбудоване меню Shopify Admin, сторінка /more). */
export interface NavEntry {
  key: string;
  /** Повний шлях (з basePath) — уже з navLink (напр. «Аналітика» працівника → аналітика складу). */
  href: string;
  group: NavGroup;
  /** Телефон: пункт нижньої панелі (true) чи аркуша «Ще» (false; «Інше» — завжди аркуш). */
  tab: boolean;
  /** Інші шляхи (з basePath), де пункт теж активний: «Склад» — на сторінках комплектації. */
  match: string[];
  /** Пункт веде на пов'язану частину (related), а не на сам розділ (опис на /more — `nav.desc.<key>.related`). */
  related: boolean;
}

/**
 * Група розділу в меню користувача або null (пункту немає): без доступу (sectionVisible) або запланований без готової
 * частини (navTarget.planned) — немає; шість основних — main; «Комплектація» — main лише без warehouse.view (інакше
 * вхід зі «Складу»); решта реалізованих — more («Інше»).
 */
export function navGroup(section: SectionDef, can: (permission: Permission) => boolean): NavGroup | null {
  if (!sectionVisible(section, can)) return null;
  if (navTarget(section, can).planned) return null;
  if ((MAIN_SECTION_KEYS as readonly string[]).includes(section.key)) return "main";
  if (section.key === PICKING_SECTION_KEY) return can("warehouse.view") ? null : "main";
  return "more";
}

/** Порядок основних пунктів: «Комплектація» (без warehouse.view) — на місці «Складу». */
const MAIN_ORDER: readonly string[] = ["dashboard", "orders", "waybills", "warehouse", PICKING_SECTION_KEY, "problems", "settings"];

/**
 * Меню користувача: спершу основні (MAIN_ORDER), далі «Інше» в порядку SECTIONS. Одне правило для даних оболонки
 * (server/shell.server.ts → макет і вбудоване меню Shopify Admin) і сторінки /more (pages/more.tsx); дозволи — ті самі
 * sectionVisible / navLink, обчислені на сервері.
 */
export function buildNavEntries(basePath: string, can: (permission: Permission) => boolean): NavEntry[] {
  const pickingSeparate = navGroup(sectionByKey(PICKING_SECTION_KEY)!, can) === "main";
  const entry = (section: SectionDef, group: NavGroup): NavEntry => {
    const target = navTarget(section, can);
    return {
      key: section.key,
      href: sectionHref(basePath, target),
      group,
      tab: group === "main" && !PHONE_SHEET_SECTION_KEYS.includes(section.key),
      match: section.key === "warehouse" && !pickingSeparate ? [`${basePath}/${PICKING_SECTION_KEY}`] : [],
      related: target.path !== section.path,
    };
  };
  const main = MAIN_ORDER.map((key) => sectionByKey(key)!)
    .filter((s) => navGroup(s, can) === "main")
    .map((s) => entry(s, "main"));
  const more = SECTIONS.filter((s) => navGroup(s, can) === "more").map((s) => entry(s, "more"));
  return [...main, ...more];
}

export function sectionByKey(key: string): SectionDef | undefined {
  return SECTIONS.find((s) => s.key === key);
}

/** Шлях сторінки «Інше» (/demo/more або /app/more). */
export function moreHref(basePath: string): string {
  return `${basePath}/${MORE_PATH}`;
}

/** Ключ опису пункту на сторінці «Інше» (app/i18n/messages/app-nav.ts). */
export function navDescriptionKey(entry: Pick<NavEntry, "key" | "related">): string {
  return entry.related ? `nav.desc.${entry.key}.related` : `nav.desc.${entry.key}`;
}

/**
 * Вбудоване меню Shopify Admin (NavMenu, routes/app-layout.tsx): «Головна» — посилання rel="home" (App Bridge робить
 * його домашньою сторінкою й не показує окремим пунктом — назва застосунку веде туди), далі решта основних розділів і
 * «Інше» (/more), якщо в користувача є другорядні модулі. На Shopify mobile це меню — список під назвою застосунку,
 * тож лише короткий перелік.
 */
export function embeddedMenuLinks(
  basePath: string,
  entries: readonly Pick<NavEntry, "key" | "href" | "group">[],
): Array<{ key: string; href: string; home: boolean }> {
  const main = entries.filter((e) => e.group === "main" && e.key !== "dashboard");
  const hasMore = entries.some((e) => e.group === "more");
  return [
    { key: "dashboard", href: basePath, home: true },
    ...main.map((e) => ({ key: e.key, href: e.href, home: false })),
    ...(hasMore ? [{ key: MORE_PATH, href: moreHref(basePath), home: false }] : []),
  ];
}
