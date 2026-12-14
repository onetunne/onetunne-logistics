/**
 * Пріоритет проблеми в центрі «Проблеми»: Критично / Високий / Звичайний / Низький (problems.priority.*).
 * Колір — лише для двох верхніх рівнів (семантичні стани UI-кіту); текст завжди поруч, тож колір не єдина ознака.
 */
import { useT } from "~/i18n";
import type { IssuePriority } from "~/modules/monitoring/codes";
import { PRIORITY_LABEL_KEYS } from "~/modules/problems/priority";
import { Badge, type BadgeTone } from "~/ui";

const TONES: Readonly<Record<IssuePriority, BadgeTone>> = {
  3: "critical",
  2: "warning",
  1: "outline",
  0: "neutral",
};

export function PriorityBadge({ priority, size = "md" }: { priority: IssuePriority; size?: "sm" | "md" }) {
  const t = useT();
  const label = t(PRIORITY_LABEL_KEYS[priority]);
  return (
    <Badge tone={TONES[priority]} size={size} title={t("problems.priority.title", { label })}>
      {label}
    </Badge>
  );
}
