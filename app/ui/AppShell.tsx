import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { cx } from "./cx";
import { ChevronDownIcon, ChevronRightIcon, CloseIcon, focusableWithin, lockPageScroll } from "./internal";
import { NavIcon } from "./NavIcon";

export interface NavItem {
  key: string;
  href: string;
  label: string;
  /** Розділ запланований на наступні етапи (показується в групі «Заплановано»). */
  planned?: boolean;
  badge?: number | string | null;
  /**
   * main — основні розділи (бічна панель; на телефоні — нижня панель), more — «Інше» (група бічної панелі, що
   * розгортається; на телефоні — аркуш «Ще»), planned — «Заплановано».
   */
  group?: "main" | "more" | "planned";
  /** Активний лише при точному збігу шляху. Для головної (dashboard) вмикається автоматично. */
  exact?: boolean;
  /** Іконка пункту (декоративна; підпис — label). */
  icon?: ReactNode;
  /** Інші шляхи, де пункт теж активний (з вкладеними), напр. «Склад» на сторінках комплектації. */
  match?: readonly string[];
  /** Телефон: false — основний пункт в аркуші «Ще», а не в нижній панелі (напр. «Налаштування»). */
  tab?: boolean;
}

export interface AppShellLabels {
  /** Група «Заплановано». */
  planned: string;
  /** Група «Інше»: бічна панель (> 768px) і заголовок модулів в аркуші «Ще». */
  more: string;
  /** Вкладка «Ще» нижньої панелі (≤ 768px) і заголовок її аркуша. */
  moreTab: string;
  /** Кнопка закриття аркуша «Ще». */
  closeMenu: string;
  /** Посилання «Перейти до вмісту» для клавіатури (показується лише при фокусі). */
  skipToContent?: string;
  /** Доступна назва навігації (за замовчуванням — назва застосунку). */
  navigation?: string;
  /** Доступна назва нижньої панелі телефона (за замовчуванням — navigation). */
  tabBar?: string;
  /** Доступна назва списку основних пунктів бічної панелі. */
  mainGroup?: string;
}

export interface AppShellProps {
  appName: string;
  nav: NavItem[];
  currentPath: string;
  /** Усередині Shopify Admin: без власної навігації та верхньої смуги (меню рендерить App Bridge). */
  embedded?: boolean;
  /** Вміст верхньої смуги праворуч (мова, тема, роль). Не показується в embedded-режимі. */
  topBar?: ReactNode;
  /**
   * Де показувати topBar на телефоні (≤ 768px): "sheet" (за замовчуванням) — унизу аркуша «Ще», а верхньої смуги на
   * телефоні немає (вміст одразу під безпечною зоною); "bar" — у компактній верхній смузі з назвою застосунку.
   * У режимі "sheet" вміст рендериться двічі (смуга ширших екранів + відкритий аркуш), тож без id у ньому.
   */
  topBarMobile?: "sheet" | "bar";
  /** Сторінка «Інше»: адреса вкладки «Ще» (без JavaScript — перехід; з ним — аркуш поверх сторінки). */
  moreHref?: string;
  banner?: ReactNode;
  footer?: ReactNode;
  labels: AppShellLabels;
  children?: ReactNode;
}

const NAV_ID = "ot-shell-nav";
const MAIN_ID = "ot-main";
const PLANNED_HEADING_ID = "ot-shell-nav-planned";
const SHEET_ID = "ot-shell-more";
const SHEET_TITLE_ID = "ot-shell-more-title";
const SHEET_MORE_HEADING_ID = "ot-shell-more-modules";
/** Ширше за телефон — бічна панель (синхронно з @media у styles.css: ≤ 768px — нижня панель). */
const WIDE_QUERY = "(min-width: 769px)";
/** Найбільше основних пунктів у нижній панелі (крім «Ще»); решта — в аркуші. */
export const MAX_TAB_ITEMS = 5;

function normalizePath(path: string): string {
  const bare = path.split(/[?#]/)[0] ?? "";
  const trimmed = bare.length > 1 ? bare.replace(/\/+$/, "") : bare;
  return trimmed || "/";
}

export function isNavItemPlanned(item: NavItem): boolean {
  return item.planned === true || item.group === "planned";
}

function navGroupOf(item: NavItem): "main" | "more" | "planned" {
  if (isNavItemPlanned(item)) return "planned";
  return item.group === "more" ? "more" : "main";
}

/**
 * Ключ активного пункту меню: currentPath дорівнює href (або одному з match) чи починається з нього + "/".
 * Корінь (key "dashboard", "/" або базовий шлях, від якого відгалужуються всі інші пункти) — лише точний збіг.
 * Якщо підходять кілька пунктів — перемагає найдовший збіг.
 */
export function findActiveNavKey(nav: readonly NavItem[], currentPath: string): string | null {
  const path = normalizePath(currentPath);
  const hrefs = nav.map((item) => normalizePath(item.href));
  let bestKey: string | null = null;
  let bestLength = -1;
  for (const [index, item] of nav.entries()) {
    const href = hrefs[index] ?? "/";
    const others = hrefs.filter((_, j) => j !== index);
    // Базовий шлях усієї навігації (напр. "/demo", від якого відгалужуються всі інші пункти).
    const isBase = others.length >= 2 && others.every((other) => other.startsWith(`${href}/`));
    const isRoot = item.key === "dashboard" || href === "/" || isBase;
    const candidates = [
      { prefix: href, exact: item.exact ?? isRoot },
      ...(item.match ?? []).map((m) => ({ prefix: normalizePath(m), exact: false })),
    ];
    for (const { prefix, exact } of candidates) {
      const matches = path === prefix || (!exact && path.startsWith(`${prefix}/`));
      if (matches && prefix.length > bestLength) {
        bestKey = item.key;
        bestLength = prefix.length;
      }
    }
  }
  return bestKey;
}

/** Розкладка пунктів: бічна панель (main / more / planned) і телефон (нижня панель / аркуш «Ще»). */
export function splitNav(nav: readonly NavItem[]): {
  main: NavItem[];
  more: NavItem[];
  planned: NavItem[];
  tabs: NavItem[];
  sheetMain: NavItem[];
} {
  const main = nav.filter((item) => navGroupOf(item) === "main");
  const tabs = main.filter((item) => item.tab !== false).slice(0, MAX_TAB_ITEMS);
  return {
    main,
    more: nav.filter((item) => navGroupOf(item) === "more"),
    planned: nav.filter((item) => navGroupOf(item) === "planned"),
    tabs,
    sheetMain: main.filter((item) => !tabs.includes(item)),
  };
}

function hasBadge(item: NavItem): boolean {
  return item.badge !== undefined && item.badge !== null && item.badge !== "";
}

/** Звичайний клік лівою кнопкою без модифікаторів (інакше — нова вкладка тощо, як у звичайного посилання). */
function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/**
 * Каркас застосунку.
 * - > 768px: фіксована ліва панель (основні пункти + група «Інше», що розгортається; відкрита, якщо поточна сторінка в
 *   ній) + верхня смуга (topBar).
 * - ≤ 768px (телефон, спершу iPhone): нижня панель вкладок (основні пункти, щонайбільше MAX_TAB_ITEMS, + «Ще») з
 *   безпечною зоною знизу; «Ще» відкриває аркуш (решта основних, «Інше», topBar), який закривається посиланням,
 *   Escape, кнопкою чи підкладкою; прокрутка сторінки під ним заблокована. Вміст не ховається під панеллю.
 * - embedded: лише банер, вміст і футер (навігацію рендерить Shopify Admin).
 */
export function AppShell({
  appName,
  nav,
  currentPath,
  embedded = false,
  topBar,
  topBarMobile = "sheet",
  moreHref,
  banner,
  footer,
  labels,
  children,
}: AppShellProps) {
  const groups = splitNav(nav);
  const activeKey = findActiveNavKey(nav, currentPath);
  const atMorePage = moreHref !== undefined && normalizePath(currentPath) === normalizePath(moreHref);
  const moreGroupActive = atMorePage || groups.more.some((item) => item.key === activeKey);
  const sheetActive =
    moreGroupActive || [...groups.sheetMain, ...groups.planned].some((item) => item.key === activeKey);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(moreGroupActive);
  const moreTabRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);

  const closeSheet = useCallback((returnFocus: boolean) => {
    setSheetOpen(false);
    if (returnFocus) window.requestAnimationFrame(() => moreTabRef.current?.focus());
  }, []);

  // Після навігації аркуш закривається; перехід у «Інше» розгортає групу бічної панелі (згорнути можна вручну).
  useEffect(() => {
    setSheetOpen(false);
  }, [currentPath]);
  useEffect(() => {
    if (moreGroupActive) setMoreOpen(true);
  }, [moreGroupActive]);

  useEffect(() => {
    if (!sheetOpen) return;
    const unlock = lockPageScroll();
    closeButtonRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeSheet(true);
        return;
      }
      // Пастка фокусу всередині відкритого аркуша.
      if (event.key === "Tab" && sheetRef.current) {
        const items = focusableWithin(sheetRef.current);
        const first = items[0];
        const last = items[items.length - 1];
        if (!first || !last) return;
        const active = document.activeElement;
        if (event.shiftKey && (active === first || !sheetRef.current.contains(active))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || !sheetRef.current.contains(active))) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);

    // Ширший екран — бічна панель, аркуш не потрібен.
    const media = window.matchMedia(WIDE_QUERY);
    const onMedia = () => {
      if (media.matches) setSheetOpen(false);
    };
    media.addEventListener("change", onMedia);

    return () => {
      unlock();
      document.removeEventListener("keydown", onKeyDown);
      media.removeEventListener("change", onMedia);
    };
  }, [sheetOpen, closeSheet]);

  if (embedded) {
    return (
      <div className="ot-shell ot-shell--embedded">
        <div className="ot-shell__main">
          {banner ? <div className="ot-shell__banner">{banner}</div> : null}
          <main id={MAIN_ID} className="ot-shell__content" tabIndex={-1}>
            {children}
          </main>
          {footer ? <footer className="ot-shell__footer">{footer}</footer> : null}
        </div>
      </div>
    );
  }

  const renderItem = (item: NavItem) => {
    const active = item.key === activeKey;
    const planned = isNavItemPlanned(item);
    return (
      <li key={item.key} className="ot-nav__item">
        <Link
          to={item.href}
          className={cx("ot-nav__link", active && "is-active", planned && "ot-nav__link--planned")}
          aria-current={active ? "page" : undefined}
        >
          {item.icon ? <span className="ot-nav__icon">{item.icon}</span> : null}
          <span className="ot-nav__label">{item.label}</span>
          {hasBadge(item) ? <span className="ot-nav__badge">{item.badge}</span> : null}
          {planned ? <span className="ot-nav__planned">{labels.planned}</span> : null}
        </Link>
      </li>
    );
  };

  const renderTab = (item: NavItem) => {
    const active = item.key === activeKey;
    return (
      <li key={item.key} className="ot-tabbar__item">
        <Link to={item.href} className={cx("ot-tabbar__link", active && "is-active")} aria-current={active ? "page" : undefined}>
          <span className="ot-tabbar__icon">{item.icon ?? <NavIcon name="dot" />}</span>
          <span className="ot-tabbar__label">{item.label}</span>
          {hasBadge(item) ? <span className="ot-tabbar__badge">{item.badge}</span> : null}
        </Link>
      </li>
    );
  };

  const renderSheetItem = (item: NavItem, variant: "row" | "tile") => {
    const active = item.key === activeKey;
    const planned = isNavItemPlanned(item);
    return (
      <li key={item.key}>
        <Link
          to={item.href}
          className={cx("ot-sheet__link", `ot-sheet__link--${variant}`, active && "is-active")}
          aria-current={active ? "page" : undefined}
          onClick={() => setSheetOpen(false)}
        >
          <span className="ot-sheet__icon">{item.icon ?? <NavIcon name="dot" />}</span>
          <span className="ot-sheet__label">{item.label}</span>
          {hasBadge(item) ? <span className="ot-nav__badge">{item.badge}</span> : null}
          {planned ? <span className="ot-nav__planned">{labels.planned}</span> : null}
          {variant === "row" ? <ChevronRightIcon className="ot-sheet__chevron" /> : null}
        </Link>
      </li>
    );
  };

  const sheetModules = [...groups.more, ...groups.planned];
  const showMoreTab =
    moreHref !== undefined || groups.sheetMain.length > 0 || sheetModules.length > 0 || Boolean(topBar && topBarMobile === "sheet");
  const moreTabClass = cx("ot-tabbar__link", sheetActive && "is-active");
  const moreTabContent = (
    <>
      <span className="ot-tabbar__icon">
        <NavIcon name="more" />
      </span>
      <span className="ot-tabbar__label">{labels.moreTab}</span>
    </>
  );
  const toggleSheet = (event: MouseEvent) => {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    if (sheetOpen) closeSheet(false);
    else setSheetOpen(true);
  };

  return (
    <div
      className={cx(
        "ot-shell",
        "ot-shell--tabbar",
        topBarMobile === "sheet" && "ot-shell--topbar-wide-only",
        sheetOpen && "ot-shell--sheet-open",
      )}
    >
      {labels.skipToContent ? (
        <a className="ot-skip-link" href={`#${MAIN_ID}`}>
          {labels.skipToContent}
        </a>
      ) : null}

      <aside id={NAV_ID} className="ot-shell__sidebar">
        <div className="ot-shell__sidebar-header">
          <span className="ot-shell__brand">{appName}</span>
        </div>
        <nav className="ot-nav" aria-label={labels.navigation ?? appName}>
          {groups.main.length > 0 ? (
            <ul className="ot-nav__list" aria-label={labels.mainGroup}>
              {groups.main.map(renderItem)}
            </ul>
          ) : null}
          {groups.more.length > 0 ? (
            <details
              className={cx("ot-nav__more", moreGroupActive && "is-active")}
              open={moreOpen}
              onToggle={(event) => setMoreOpen(event.currentTarget.open)}
            >
              <summary className="ot-nav__more-summary">
                <span className="ot-nav__icon">
                  <NavIcon name="more" />
                </span>
                <span className="ot-nav__label">{labels.more}</span>
                <ChevronDownIcon className="ot-nav__chevron" />
              </summary>
              <ul className="ot-nav__list">{groups.more.map(renderItem)}</ul>
            </details>
          ) : null}
          {groups.planned.length > 0 ? (
            <div className="ot-nav__group">
              <p className="ot-nav__heading" id={PLANNED_HEADING_ID}>
                {labels.planned}
              </p>
              <ul className="ot-nav__list" aria-labelledby={PLANNED_HEADING_ID}>
                {groups.planned.map(renderItem)}
              </ul>
            </div>
          ) : null}
        </nav>
      </aside>

      <div className="ot-shell__main">
        <header className={cx("ot-shell__topbar", !topBar && "ot-shell__topbar--bare")}>
          <span className="ot-shell__topbar-name">{appName}</span>
          {topBar ? <div className="ot-shell__topbar-slot">{topBar}</div> : null}
        </header>
        {banner ? <div className="ot-shell__banner">{banner}</div> : null}
        <main id={MAIN_ID} className="ot-shell__content" tabIndex={-1}>
          {children}
        </main>
        {footer ? <footer className="ot-shell__footer">{footer}</footer> : null}
      </div>

      <nav className="ot-tabbar" aria-label={labels.tabBar ?? labels.navigation ?? appName}>
        <ul className="ot-tabbar__list">
          {groups.tabs.map(renderTab)}
          {showMoreTab ? (
            <li className="ot-tabbar__item">
              {moreHref !== undefined ? (
                <Link
                  ref={(el) => {
                    moreTabRef.current = el;
                  }}
                  to={moreHref}
                  className={moreTabClass}
                  aria-current={atMorePage ? "page" : sheetActive ? "true" : undefined}
                  aria-haspopup="dialog"
                  aria-expanded={sheetOpen}
                  aria-controls={sheetOpen ? SHEET_ID : undefined}
                  onClick={toggleSheet}
                >
                  {moreTabContent}
                </Link>
              ) : (
                <button
                  ref={(el) => {
                    moreTabRef.current = el;
                  }}
                  type="button"
                  className={moreTabClass}
                  aria-current={sheetActive ? "true" : undefined}
                  aria-haspopup="dialog"
                  aria-expanded={sheetOpen}
                  aria-controls={sheetOpen ? SHEET_ID : undefined}
                  onClick={toggleSheet}
                >
                  {moreTabContent}
                </button>
              )}
            </li>
          ) : null}
        </ul>
      </nav>

      {sheetOpen ? (
        <>
          <div className="ot-sheet-overlay" aria-hidden="true" onClick={() => closeSheet(true)} />
          <div ref={sheetRef} id={SHEET_ID} className="ot-sheet" role="dialog" aria-modal="true" aria-labelledby={SHEET_TITLE_ID}>
            <div className="ot-sheet__header">
              <h2 id={SHEET_TITLE_ID} className="ot-sheet__title">
                {labels.moreTab}
              </h2>
              <button
                ref={closeButtonRef}
                type="button"
                className="ot-shell__icon-button"
                aria-label={labels.closeMenu}
                onClick={() => closeSheet(true)}
              >
                <CloseIcon />
              </button>
            </div>
            <nav className="ot-sheet__nav" aria-labelledby={SHEET_TITLE_ID}>
              {groups.sheetMain.length > 0 ? (
                <ul className="ot-sheet__rows">{groups.sheetMain.map((item) => renderSheetItem(item, "row"))}</ul>
              ) : null}
              {sheetModules.length > 0 ? (
                <>
                  <p className="ot-sheet__heading" id={SHEET_MORE_HEADING_ID}>
                    {labels.more}
                  </p>
                  <ul className="ot-sheet__grid" aria-labelledby={SHEET_MORE_HEADING_ID}>
                    {sheetModules.map((item) => renderSheetItem(item, "tile"))}
                  </ul>
                </>
              ) : null}
            </nav>
            {topBar && topBarMobile === "sheet" ? <div className="ot-sheet__extra">{topBar}</div> : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
