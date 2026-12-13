import type { TFunction } from "~/i18n";
import { NavIcon, type NavIconName, type NavItem } from "~/ui";
import type { ShellNavItem } from "./shell-types";

/**
 * Іконка кожного розділу меню (монохромні SVG UI-кіту). Запланованих розділів у меню немає — для них (і для нового
 * розділу без іконки) — нейтральна крапка.
 */
export const SECTION_ICONS: Readonly<Record<string, NavIconName>> = {
  dashboard: "home",
  orders: "bag",
  waybills: "truck",
  warehouse: "box",
  problems: "alert",
  settings: "sliders",
  picking: "clipboard",
  products: "tag",
  returns: "return",
  production: "factory",
  finance: "banknote",
  analytics: "chart",
  countryRules: "globe",
  staff: "users",
  telegram: "send",
};

export function sectionIcon(key: string): NavIconName {
  return SECTION_ICONS[key] ?? "dot";
}

/**
 * Пункти AppShell з даних оболонки (server/shell.server.ts — buildNavEntries): адреси, групи й видимість уже обчислено на
 * сервері (sectionVisible / navLink); тут лише підписи (nav.<key>) та іконки.
 */
export function shellNavItems(nav: readonly ShellNavItem[], t: TFunction): NavItem[] {
  return nav.map((n) => ({
    key: n.key,
    href: n.href,
    label: t(`nav.${n.key}`),
    group: n.group,
    tab: n.tab,
    match: n.match,
    badge: n.badge,
    icon: <NavIcon name={sectionIcon(n.key)} />,
  }));
}
