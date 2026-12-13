import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { NavMenu } from "@shopify/app-bridge-react";
import { LayoutBody } from "~/components/layout";
import { embeddedMenuLinks } from "~/domain/navigation";
import { getRequestContext } from "~/server/context.server";
import { buildShellData } from "~/server/shell.server";
import { getEnv } from "~/lib/env.server";
import { useT } from "~/i18n";

/** Вбудований режим Shopify Admin: автентифікація завжди через authenticate.admin. */
export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  return { ...(await buildShellData(ctx)), apiKey: getEnv().SHOPIFY_API_KEY ?? "" };
}

export default function AppLayout() {
  const data = useLoaderData<typeof loader>();
  const t = useT();
  return (
    <AppProvider apiKey={data.apiKey}>
      {/*
        Меню Shopify Admin (на телефоні — список під назвою застосунку): лише основні розділи й «Інше» (/app/more).
        «Головна» — rel="home": App Bridge робить її домашньою сторінкою й не показує окремим пунктом (назва застосунку
        веде туди). Пункти — з даних оболонки (дозволи вже враховано на сервері).
      */}
      <NavMenu>
        {embeddedMenuLinks(data.basePath, data.nav).map((link) =>
          link.home ? (
            <a key={link.key} href={link.href} rel="home">
              {t("nav.dashboard")}
            </a>
          ) : (
            <a key={link.key} href={link.href}>
              {t(`nav.${link.key}`)}
            </a>
          ),
        )}
      </NavMenu>
      <LayoutBody embedded />
    </AppProvider>
  );
}

// Shopify потребує, щоб React Router перехоплював відповіді з заголовками.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
