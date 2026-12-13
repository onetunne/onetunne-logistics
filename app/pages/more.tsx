import { Link } from "react-router";
import { useShell } from "~/components/shell";
import { ShellControls } from "~/components/shell-controls";
import { sectionIcon } from "~/components/shell-nav";
import type { ShellNavItem } from "~/components/shell-types";
import { navDescriptionKey } from "~/domain/navigation";
import { useT } from "~/i18n";
import { Card, EmptyState, NavIcon, Page, Stack, Text } from "~/ui";

/**
 * «Інше» (/demo/more, /app/more): другорядні модулі (товари, повернення, виробництво, фінанси, аналітика, правила країн,
 * працівники, Telegram…) — лише ті, що дозволені користувачеві. Список — ті самі пункти «Інше», що й у меню: дані оболонки
 * макета (server/shell.server.ts → buildNavEntries: sectionVisible / navLink, обчислено на сервері), тож сторінка й меню
 * не можуть розійтися, а власного loader-а (і нових даних) у сторінки немає. Кожна сторінка модуля все одно перевіряє
 * дозволи сама (фінанси — лише власник). На телефоні поза Shopify Admin сторінка ще й показує основні пункти, яких
 * немає в нижній панелі («Налаштування»), і перемикачі мови / теми / ролі — усе доступне й без аркуша «Ще».
 */
function MoreList({ items, label }: { items: ShellNavItem[]; label?: string }) {
  const t = useT();
  return (
    <ul className="ot-more-list" aria-label={label}>
      {items.map((item) => (
        <li key={item.key}>
          <Link to={item.href} className="ot-more-list__link">
            <span className="ot-more-list__icon">
              <NavIcon name={sectionIcon(item.key)} />
            </span>
            <span className="ot-more-list__text">
              <span className="ot-more-list__title">{t(`nav.${item.key}`)}</span>
              <span className="ot-more-list__desc">{t(navDescriptionKey(item))}</span>
            </span>
            <NavIcon name="chevron" className="ot-more-list__chevron" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

export default function MorePage() {
  const t = useT();
  const shell = useShell();
  const modules = shell.nav.filter((item) => item.group === "more");
  const phoneExtras = shell.nav.filter((item) => item.group === "main" && !item.tab);
  // У Shopify Admin меню — App Bridge («Налаштування» там є), перемикачі — у футері макета.
  const standalone = shell.basePath === "/demo";
  return (
    <Page title={t("nav.more")} subtitle={t("nav.more.subtitle")} width="narrow">
      <Stack gap={5}>
        {modules.length > 0 ? (
          <MoreList items={modules} label={t("nav.group.more")} />
        ) : (
          <Card>
            <EmptyState title={t("nav.more.empty")} />
          </Card>
        )}
        {standalone ? (
          <section className="ot-more-phone" aria-labelledby="ot-more-phone-title">
            <Text as="h2" variant="heading-sm" id="ot-more-phone-title">
              {t("nav.more.phone")}
            </Text>
            {phoneExtras.length > 0 ? <MoreList items={phoneExtras} /> : null}
            <Card>
              <ShellControls />
            </Card>
          </section>
        ) : null}
      </Stack>
    </Page>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
