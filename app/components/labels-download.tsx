/**
 * Об'єднаний PDF етикеток перевізника (маршрут picking/labels): завантаження через fetch і банер результату.
 * Спільне для «Комплектації» й масового друку документів (/bulk/documents.print, етап 7). Викликається лише з обробників
 * подій у браузері; у вбудованому застосунку App Bridge додає до fetch токен сесії.
 */
import { hasKey, useT } from "~/i18n";
import { Banner } from "~/ui";

/** Відповідь маршруту етикеток: пропущені замовлення (заголовок або тіло JSON). */
export interface LabelsOutcome {
  tone: "success" | "warning" | "critical";
  messageKey: string;
  params?: Record<string, string | number>;
  skipped: Array<{ n: string; r: string }>;
}

function parseSkipped(value: string | null): Array<{ n: string; r: string }> {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(value));
    return Array.isArray(parsed)
      ? parsed.filter((x): x is { n: string; r: string } => typeof x === "object" && x !== null && typeof x.n === "string" && typeof x.r === "string")
      : [];
  } catch {
    return [];
  }
}

/** Завантажує об'єднаний PDF етикеток через fetch (у вбудованому застосунку App Bridge додає токен сесії). */
export async function downloadLabels(url: string): Promise<LabelsOutcome> {
  let response: Response;
  try {
    response = await window.fetch(url, { credentials: "same-origin", redirect: "manual", headers: { Accept: "application/pdf" } });
  } catch {
    return { tone: "critical", messageKey: "packing.labels.error.network", skipped: [] };
  }
  if (response.type === "opaqueredirect" || response.redirected) return { tone: "critical", messageKey: "packing.labels.error.session", skipped: [] };
  const type = (response.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (response.ok && type === "application/pdf") {
    const blob = new Blob([await response.arrayBuffer()], { type: "application/pdf" });
    const objectUrl = URL.createObjectURL(blob);
    const opened = window.open(objectUrl, "_blank");
    if (!opened) {
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = "labels.pdf";
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    const skipped = parseSkipped(response.headers.get("X-OT-Labels-Skipped"));
    const included = Number(response.headers.get("X-OT-Labels-Included") ?? "0");
    return { tone: skipped.length > 0 ? "warning" : "success", messageKey: "packing.labels.result", params: { included, skipped: skipped.length }, skipped };
  }
  if (type === "application/json") {
    const body = (await response.json().catch(() => null)) as { error?: string; skipped?: Array<{ n: string; r: string }> } | null;
    return { tone: "warning", messageKey: body?.error ?? "packing.labels.error.generic", skipped: Array.isArray(body?.skipped) ? body.skipped : [] };
  }
  if (response.status === 403) return { tone: "critical", messageKey: "packing.labels.error.forbidden", skipped: [] };
  if (type === "text/html") return { tone: "critical", messageKey: "packing.labels.error.session", skipped: [] };
  return { tone: "critical", messageKey: "packing.labels.error.generic", skipped: [] };
}

export function LabelsBanner({ outcome, isDemo }: { outcome: LabelsOutcome; isDemo: boolean }) {
  const t = useT();
  const allUnsupported = outcome.skipped.length > 0 && outcome.skipped.every((s) => s.r === "not_supported");
  return (
    <Banner tone={outcome.tone} title={t("packing.labels.title")}>
      <p>{hasKey(outcome.messageKey) ? t(outcome.messageKey, outcome.params) : t("packing.labels.error.generic")}</p>
      {outcome.skipped.length > 0 ? (
        <ul>
          {outcome.skipped.map((s) => (
            <li key={`${s.n}-${s.r}`}>{t("packing.labels.skippedLine", { number: s.n, reason: hasKey(`packing.labels.reason.${s.r}`) ? t(`packing.labels.reason.${s.r}`) : s.r })}</li>
          ))}
        </ul>
      ) : null}
      {allUnsupported && isDemo ? <p>{t("packing.labels.demoNote")}</p> : null}
    </Banner>
  );
}
