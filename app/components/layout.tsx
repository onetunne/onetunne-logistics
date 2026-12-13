import { Outlet, useLocation } from "react-router";
import { moreHref } from "~/domain/navigation";
import { useT } from "~/i18n";
import { AppShell, Banner, Button, InlineCode, Stack, Text } from "~/ui";
import type { ShellData } from "./shell-types";
import { AskSidekick } from "./ask-sidekick";
import { useShell } from "./shell";
import { ShellControls } from "./shell-controls";
import { shellNavItems } from "./shell-nav";

/**
 * Спільний макет для демо та вбудованого режиму. Меню — шість основних розділів + «Інше» (дані оболонки,
 * buildNavEntries): > 768px — бічна панель, ≤ 768px — нижня панель із «Ще» (аркуш: «Налаштування», «Інше», мова / тема /
 * роль у демо). У Shopify Admin меню рендерить App Bridge (routes/app-layout.tsx).
 */
export function LayoutBody({ embedded }: { embedded: boolean }) {
  const t = useT();
  const shell = useShell();
  const location = useLocation();
  const banner = (
    <>
      {shell.mode === "demo" ? (
        <Banner tone="info" title={t("demo.banner.title")}>
          {t("demo.banner.body")}
        </Banner>
      ) : null}
      {shell.storeMismatch ? (
        <StoreMismatchBanner
          mismatch={shell.storeMismatch}
          basePath={shell.basePath}
          isOwner={shell.actor.role === "owner"}
          userId={shell.actor.id.replace(/^shopify:/, "")}
        />
      ) : null}
      {shell.automation.globalPause ? (
        <Banner tone="warning" title={t("dashboard.automation.pausedTitle")}>
          {t("dashboard.automation.pausedBody")}
        </Banner>
      ) : null}
      {embedded ? <AskSidekick /> : null}
    </>
  );
  return (
    <AppShell
      appName={t("app.name")}
      embedded={embedded}
      currentPath={location.pathname}
      // Адреси вже обчислено на сервері (navLink: напр. «Аналітика» працівника → аналітика складу) — ті самі, що в
      // меню Shopify Admin; ті самі дозволи перевіряє сервер на кожній сторінці.
      nav={shellNavItems(shell.nav, t)}
      moreHref={moreHref(shell.basePath)}
      labels={{
        planned: t("common.planned"),
        more: t("nav.more"),
        moreTab: t("nav.moreTab"),
        closeMenu: t("common.closeMenu"),
        navigation: t("common.navigation"),
        mainGroup: t("nav.group.main"),
      }}
      topBar={<ShellControls />}
      banner={banner}
      footer={embedded ? <ShellControls /> : null}
    >
      <Outlet />
    </AppShell>
  );
}

/**
 * Червоне попередження «дані іншого магазину». Власник — кнопка просто до розділу «Магазин Shopify» у «Налаштуваннях»
 * (там перехід і синхронізація; дія — лише власник, перевіряє сервер). Працівник «Налаштувань» не бачить — тому пояснення,
 * як стати власником, і його Shopify User ID (той самий, що на сторінці «Працівники»).
 */
export function StoreMismatchBanner({
  mismatch,
  basePath,
  isOwner,
  userId,
}: {
  mismatch: NonNullable<ShellData["storeMismatch"]>;
  basePath: string;
  isOwner: boolean;
  userId: string;
}) {
  const t = useT();
  return (
    <Banner
      tone="critical"
      title={t("shopifyStore.mismatch.title")}
      action={
        isOwner ? (
          <Button variant="primary" to={`${basePath}/settings?tab=store#shopify-store`}>
            {t("shopifyStore.mismatch.openSettings")}
          </Button>
        ) : (
          <Button to={`${basePath}/staff`}>{t("shopifyStore.mismatch.openStaff")}</Button>
        )
      }
    >
      <Stack gap={2}>
        <Text>
          {t("shopifyStore.mismatch.body", {
            session: mismatch.sessionShop,
            bound: mismatch.boundShop ?? t("shopifyStore.unknownShop"),
          })}
        </Text>
        {isOwner ? null : (
          <Text>
            {t("shopifyStore.mismatch.notOwner")} <InlineCode>{userId}</InlineCode>
          </Text>
        )}
      </Stack>
    </Banner>
  );
}
