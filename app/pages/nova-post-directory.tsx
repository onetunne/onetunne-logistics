/**
 * Ресурсний маршрут (лише GET, без компонента): пошук у довіднику Nova Post для вибору відділення відправника
 * («Налаштування → Відправник»).
 *   ?q=<назва населеного пункту>  → населені пункти країни відправника;
 *   ?settlementId=<id>            → відділення цього населеного пункту, з яких можна відправляти посилки.
 * Авторизація — як у сторінок (getRequestContext: /app → Shopify, /demo → демо); право settings.manage перевіряє сервіс.
 * Нічого не змінює й не зберігає. Відповідь — назви й адреси відділень Nova Post (не персональні дані).
 * Демо — вигаданий довідник без звернень до Nova Post.
 */
import { data, type LoaderFunctionArgs } from "react-router";
import { ForbiddenError } from "~/domain/permissions";
import type { NovaPostDivision, NovaPostSettlement } from "~/integrations/carriers/nova-post/directory";
import { listSenderDivisions, searchSenderSettlements, type DirectoryFailure } from "~/modules/shipments/sender-division.server";
import { getRequestContext } from "~/server/context.server";

export type DirectoryLookupFailure = DirectoryFailure | "forbidden";

export type NovaPostDirectoryResponse =
  | { kind: "settlements"; ok: true; demo: boolean; query: string; items: NovaPostSettlement[] }
  | { kind: "divisions"; ok: true; demo: boolean; settlementId: number; items: NovaPostDivision[] }
  | { kind: "settlements" | "divisions"; ok: false; reason: DirectoryLookupFailure };

const HEADERS = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  const params = new URL(request.url).searchParams;
  const rawSettlement = params.get("settlementId");
  const kind = rawSettlement !== null ? "divisions" : "settlements";
  try {
    if (rawSettlement !== null) {
      const settlementId = /^\d{1,12}$/.test(rawSettlement) ? Number(rawSettlement) : NaN;
      const result = await listSenderDivisions(ctx, settlementId);
      return data<NovaPostDirectoryResponse>(result.ok ? { kind: "divisions", ...result } : { kind, ok: false, reason: result.reason }, {
        headers: HEADERS,
      });
    }
    const result = await searchSenderSettlements(ctx, params.get("q") ?? "");
    return data<NovaPostDirectoryResponse>(result.ok ? { kind: "settlements", ...result } : { kind, ok: false, reason: result.reason }, {
      headers: HEADERS,
    });
  } catch (e) {
    if (e instanceof ForbiddenError) return data<NovaPostDirectoryResponse>({ kind, ok: false, reason: "forbidden" }, { status: 403, headers: HEADERS });
    throw e;
  }
}
