import type { ReactNode } from "react";

/**
 * Монохромні іконки навігації (inline SVG 24×24, currentColor, без зовнішніх ресурсів і емодзі — однаково в усіх
 * системах і в обох темах). Назви загальні (UI-кіт не знає розділів застосунку): відповідність розділ → іконка —
 * app/components/shell-nav.tsx.
 */
export const NAV_ICON_NAMES = [
  "home",
  "bag",
  "truck",
  "box",
  "alert",
  "sliders",
  "more",
  "clipboard",
  "tag",
  "return",
  "factory",
  "banknote",
  "chart",
  "globe",
  "users",
  "send",
  "chevron",
  "dot",
] as const;

export type NavIconName = (typeof NAV_ICON_NAMES)[number];

const PATHS: Record<NavIconName, ReactNode> = {
  home: (
    <>
      <path d="M3.5 10.5L12 3.75l8.5 6.75" />
      <path d="M5.75 9v10.25c0 .41.34.75.75.75h3.75v-5.5h3.5V20h3.75c.41 0 .75-.34.75-.75V9" />
    </>
  ),
  bag: (
    <>
      <path d="M5.5 7.75h13l1 12.5h-15l1-12.5z" />
      <path d="M9 7.75V7a3 3 0 0 1 6 0v.75" />
    </>
  ),
  truck: (
    <>
      <path d="M2.75 6.25h10.5V16H2.75z" />
      <path d="M13.25 9.25h3.9l3.1 3.55V16h-7" />
      <circle cx="7" cy="17.25" r="1.75" />
      <circle cx="16.75" cy="17.25" r="1.75" />
    </>
  ),
  box: (
    <>
      <path d="M12 3.25l8 4.25v9L12 20.75l-8-4.25v-9l8-4.25z" />
      <path d="M4 7.5l8 4.25 8-4.25" />
      <path d="M12 11.75v9" />
    </>
  ),
  alert: (
    <>
      <path d="M12 3.75l9 15.75H3L12 3.75z" />
      <path d="M12 10v4.25" />
      <path d="M12 17.25v.01" />
    </>
  ),
  sliders: (
    <>
      <path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="17" cy="17" r="2" />
    </>
  ),
  more: (
    <>
      <circle cx="5.5" cy="12" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.6" fill="currentColor" stroke="none" />
    </>
  ),
  clipboard: (
    <>
      <rect x="5" y="4.5" width="14" height="16" rx="2" />
      <path d="M9 4.5V3.75h6v.75" />
      <path d="M8.75 12.75l2.25 2.25 4.25-4.5" />
    </>
  ),
  tag: (
    <>
      <path d="M11.25 3.75H4.5a.75.75 0 0 0-.75.75v6.75l9 9 7.5-7.5-9-9z" />
      <circle cx="8" cy="8" r="1.25" />
    </>
  ),
  return: (
    <>
      <path d="M8.5 6.25L4.25 10.5l4.25 4.25" />
      <path d="M4.25 10.5h10.5a5 5 0 0 1 0 10H11" />
    </>
  ),
  factory: (
    <>
      <path d="M3.5 20.25V11l5 3v-3l5 3V4.75h6.5v15.5H3.5z" />
      <path d="M7 17.25h2M12 17.25h2" />
    </>
  ),
  banknote: (
    <>
      <rect x="3" y="6.25" width="18" height="11.5" rx="2" />
      <circle cx="12" cy="12" r="2.5" />
      <path d="M6.5 9.75v.01M17.5 14.25v.01" />
    </>
  ),
  chart: (
    <>
      <path d="M4 20h16" />
      <path d="M7 16.5V11M12 16.5V6.5M17 16.5v-7.5" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="8.75" />
      <path d="M3.25 12h17.5" />
      <path d="M12 3.25c2.4 2.4 3.6 5.3 3.6 8.75S14.4 18.35 12 20.75c-2.4-2.4-3.6-5.3-3.6-8.75S9.6 5.65 12 3.25z" />
    </>
  ),
  users: (
    <>
      <circle cx="9" cy="8.25" r="3.25" />
      <path d="M3 19.75a6 6 0 0 1 12 0" />
      <path d="M15.5 5.1a3.25 3.25 0 0 1 0 6.3M17.25 14.1a6 6 0 0 1 3.75 5.65" />
    </>
  ),
  send: (
    <>
      <path d="M20.75 3.25L3.25 10.5l6.75 2.75 2.75 7.5 8-17.5z" />
      <path d="M10 13.25l4.5-4.5" />
    </>
  ),
  chevron: <path d="M9.5 5.75L15.75 12 9.5 18.25" />,
  dot: <circle cx="12" cy="12" r="3.5" />,
};

export function isNavIconName(value: string): value is NavIconName {
  return (NAV_ICON_NAMES as readonly string[]).includes(value);
}

/** Іконка пункту меню (декоративна: aria-hidden, підпис — текст пункту). */
export function NavIcon({ name, className }: { name: NavIconName; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="24"
      height="24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      {PATHS[name]}
    </svg>
  );
}
