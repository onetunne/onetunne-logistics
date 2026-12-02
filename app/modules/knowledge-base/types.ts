/**
 * Етап 7 (S7-1): база знань ONE TUNNE (D14, docs/stage7-design.md §13) — короткі кураторські статті uk/en у
 * репозиторії. Без персональних даних і без даних магазину (лише як працює застосунок). Тексти затверджує власник
 * (відкрите питання §17); статті для власника (фінанси) — лише власнику.
 */
import type { HELP_TOPICS } from "~/modules/commands/catalog";

export type HelpTopic = (typeof HELP_TOPICS)[number];
export type HelpLanguage = "uk" | "en";
/** all — будь-який активний користувач; owner — лише власник із доступом до фінансів (canFinance). */
export type HelpAudience = "all" | "owner";

export interface HelpArticle {
  /** Спільний для мов ідентифікатор, напр. "create-waybill" (^[a-z0-9][a-z0-9-]{1,63}$). */
  slug: string;
  language: HelpLanguage;
  topic: HelpTopic;
  audience: HelpAudience;
  /** ≤ 80 символів. */
  title: string;
  /** ≤ 600 символів: суть відповіді. */
  summary: string;
  /** Ключові слова для пошуку (нижній регістр; основи слів). */
  keywords: readonly string[];
  /** Сторінки застосунку (шлях без /app, ≤ 2) з фіксованим англійським підписом. */
  links: ReadonlyArray<{ path: string; name: string }>;
}
