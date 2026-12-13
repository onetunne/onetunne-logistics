import type { NavEntry } from "~/domain/navigation";
import type { AutomationMode } from "~/modules/settings/schema";

/**
 * Пункт меню в даних оболонки (server/shell.server.ts — buildNavEntries): group main — шість основних розділів
 * (+ «Комплектація» без warehouse.view), more — «Інше»; tab — у нижній панелі телефона; badge — лічильник («Проблеми»).
 */
export type ShellNavItem = NavEntry & { badge: number | null };

/** Дані макета (demo-layout / app-layout), доступні всім сторінкам через useShell(). */
export interface ShellData {
  mode: "demo" | "production";
  basePath: "/demo" | "/app";
  actor: { id: string; displayName: string; role: "owner" | "staff"; permissions: string[] };
  nav: ShellNavItem[];
  automation: { mode: AutomationMode; globalPause: boolean };
  openProblems: number;
  demo: { passwordProtected: boolean } | null;
  /** Робочий режим: застосунок відкрито в магазині, якому НЕ належать дані (потрібен перехід у «Налаштуваннях»). */
  storeMismatch?: { sessionShop: string; boundShop: string | null } | null;
  apiKey?: string;
}
