/**
 * Етап 6, WP5: ресурсний маршрут …/finance/shipping/sample?format=csv|xlsx — ВИГАДАНИЙ зразок файла рахунку для майстра
 * імпорту (docs/stage6-design.md §19 п. 9; app/modules/finance-import/sample.server.ts). ЛИШЕ демо (404 у робочому
 * режимі, до перевірки доступу) і finance.view + роль owner (403 текстом). Лише GET; вміст — вкладення без кешування.
 * Справжніх зразків рахунків Нової пошти немає — файл це прямо каже в першому рядку.
 */
import type { LoaderFunctionArgs } from "react-router";
import { translate, type Locale } from "~/i18n";
import { canFinance } from "~/modules/finance/core/access.server";
import { financeLabelKeys, type FinanceErrorCode } from "~/modules/finance/core/labels";
import { buildDemoSample } from "~/modules/finance-import/sample.server";
import { getRequestContext } from "~/server/context.server";

function text(locale: Locale, status: number, code: FinanceErrorCode): Response {
  return new Response(translate(locale, financeLabelKeys.error(code)), {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
  });
}

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  if (ctx.mode !== "demo") throw new Response("Not Found", { status: 404 });
  if (!canFinance(ctx.actor, "view")) return text(ctx.locale, 403, "forbidden");
  const format = new URL(request.url).searchParams.get("format") === "xlsx" ? "xlsx" : "csv";
  const file = await buildDemoSample(ctx, format);
  return new Response(new Blob([file.body as Uint8Array<ArrayBuffer>]), {
    status: 200,
    headers: {
      "Content-Type": file.contentType,
      "Content-Disposition": `attachment; filename="${file.fileName}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
