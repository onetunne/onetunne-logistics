/**
 * Історія проблеми (issue_events): хто (людина або «Система»), коли (Europe/Kyiv), що сталося і примітка.
 * Згорнуто за замовчуванням — у картці лишається лише лічильник подій.
 */
import { useLocale, useT, type TFunction } from "~/i18n";
import { formatDateTime } from "~/lib/format";
import { Disclosure, Timeline, type TimelineItem } from "~/ui";

export interface IssueHistoryItem {
  id: string;
  type: string;
  actorName: string | null;
  system: boolean;
  params: Record<string, string | number | boolean | null>;
  note: string | null;
  createdAt: Date | string;
}

const TONES: Readonly<Record<string, TimelineItem["tone"]>> = {
  opened: "warning",
  worsened: "critical",
  reopened: "warning",
  improved: "success",
  resolved: "success",
  auto_resolved: "success",
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Подробиці події без персональних даних: значення й поріг, зміна рівня, вид сповіщення. */
function details(t: TFunction, item: IssueHistoryItem): string | null {
  const p = item.params;
  const value = num(p.value);
  const threshold = num(p.threshold);
  const unit = p.unit === "h" || p.unit === "d" || p.unit === "count" ? p.unit : null;
  const valueText =
    value !== null && unit ? t(`problems.history.value.${unit}`, { value, threshold: threshold ?? "—" }) : null;
  switch (item.type) {
    case "opened":
      return valueText;
    case "worsened":
    case "improved":
    case "reopened": {
      const from = num(p.previousLevel);
      const to = num(p.level);
      const level = from !== null && to !== null ? t("problems.history.level", { from, to }) : null;
      return [valueText, level].filter(Boolean).join(" · ") || null;
    }
    case "notified":
      return p.change === "new" || p.change === "worse" || p.change === "repeat" ? t(`problems.history.notified.${p.change}`) : null;
    default:
      return null;
  }
}

export function IssueHistory({ entries }: { entries: readonly IssueHistoryItem[] }) {
  const t = useT();
  const locale = useLocale();
  if (entries.length === 0) return null;
  const items: TimelineItem[] = [...entries].reverse().map((item) => {
    const who = item.system ? t("problems.history.system") : (item.actorName ?? t("problems.history.unknownActor"));
    const text = details(t, item);
    return {
      id: item.id,
      title: `${t(`problems.history.type.${item.type}`)} · ${who}`,
      description:
        text || item.note ? (
          <>
            {text ? <span>{text}</span> : null}
            {text && item.note ? <br /> : null}
            {item.note ? <q>{item.note}</q> : null}
          </>
        ) : undefined,
      time: formatDateTime(item.createdAt, locale),
      tone: TONES[item.type] ?? "default",
    };
  });
  return (
    <Disclosure summary={t("problems.history.title", { count: entries.length })}>
      <Timeline items={items} />
    </Disclosure>
  );
}
