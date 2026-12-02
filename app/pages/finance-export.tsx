/**
 * Етап 6, WP10: ресурсний маршрут експорту фінансів (docs/stage6-design.md §13.2) …/finance/export?dataset=&format=csv|xlsx
 * &from=&to=&currency=&sep=semicolon|comma&granularity=&compare=previous|lastYear. Лише GET; finance.view + роль owner у
 * loader (працівник і підроблений працівник із дозволом → 403 без переадресації) і повторно в сервісі експорту.
 * Відповідь — файл (Content-Disposition: attachment; Cache-Control: private, no-store; nosniff; X-Export-*) або
 * text/plain людським текстом мовою запиту з ключем i18n у X-Export-Error. У вбудованому застосунку сторінка завантажує
 * файл через fetch + Blob (App Bridge додає токен сесії) — finance-reports.tsx.
 */
import type { LoaderFunctionArgs } from "react-router";
import { ForbiddenError } from "~/domain/permissions";
import { hasKey, translate, type Locale, type TranslateParams } from "~/i18n";
import { DomainError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { businessDate } from "~/lib/periods";
import { canFinance } from "~/modules/finance/core/access.server";
import { FINANCE_EXPORT_HEADERS, parseFinanceExportParams } from "~/modules/finance-reports/export-contract";
import { exportFinanceDataset } from "~/modules/finance-reports/export.server";
import { getRequestContext } from "~/server/context.server";

const BASE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

function text(locale: Locale, status: number, key: string, params?: TranslateParams): Response {
  const k = hasKey(key) ? key : "financeReports.export.error.generic";
  return new Response(translate(locale, k, params), {
    status,
    headers: { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8", [FINANCE_EXPORT_HEADERS.error]: k },
  });
}

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  if (!canFinance(ctx.actor, "view")) return text(ctx.locale, 403, "financeReports.export.error.forbidden");
  const parsed = parseFinanceExportParams(new URL(request.url).searchParams, businessDate(ctx.now()));
  if (!parsed.ok) return text(ctx.locale, 400, `financeReports.export.error.${parsed.error}`);
  try {
    const file = await exportFinanceDataset(ctx, parsed.params, { locale: ctx.locale });
    const body = typeof file.body === "string" ? file.body : new Blob([file.body as BlobPart]);
    return new Response(body, {
      status: 200,
      headers: {
        ...BASE_HEADERS,
        "Content-Type": file.contentType,
        "Content-Disposition": `attachment; filename="${file.fileName}"`,
        [FINANCE_EXPORT_HEADERS.rows]: String(file.rows),
        [FINANCE_EXPORT_HEADERS.truncated]: file.truncated ? "1" : "0",
        [FINANCE_EXPORT_HEADERS.dataset]: file.dataset,
        [FINANCE_EXPORT_HEADERS.format]: file.format,
      },
    });
  } catch (e) {
    if (e instanceof ForbiddenError) return text(ctx.locale, 403, "financeReports.export.error.forbidden");
    if (e instanceof DomainError) return text(ctx.locale, e.status >= 400 && e.status < 500 ? e.status : 409, e.code, e.params);
    logger.error("finance.export_failed", { dataset: parsed.params.dataset, error: e });
    return text(ctx.locale, 500, "financeReports.export.error.generic");
  }
}
