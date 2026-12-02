/**
 * Етап 7: група кнопок «Масові дії» на сторінках «Замовлення», «Проблеми», «Накладні» й «Комплектація».
 * Посилання й фільтр будує loader (`bulkEntryLinks`, app/modules/bulk-operations/entry-links.server.ts) — лише види, на
 * які актор має дозволи; рішення однаково ухвалює сервер сторінки /bulk/:kind. Група переноситься на вузькому екрані.
 */
import { useHref } from "~/components/shell";
import { useT } from "~/i18n";
import type { BulkEntryLink } from "~/modules/bulk-operations/entry-links.server";
import { Button, Stack, Text } from "~/ui";

export function BulkEntryLinks({ links }: { links: readonly BulkEntryLink[] }) {
  const t = useT();
  const href = useHref();
  if (links.length === 0) return null;
  return (
    <nav aria-label={t("bulkOp.entry.title")}>
      <Stack direction="horizontal" gap={2} align="center" wrap>
        <Text as="span" variant="body-sm" weight="semibold">
          {t("bulkOp.entry.title")}
        </Text>
        {links.map((link) => (
          <Button key={link.kind} size="sm" to={`${href(`bulk/${link.kind}`)}${link.search}`}>
            {t(`bulkOp.entry.${link.kind}`)}
          </Button>
        ))}
        {links.some((link) => link.search) ? (
          <Text as="span" variant="caption" tone="subdued">
            {t("bulkOp.entry.withFilter")}
          </Text>
        ) : null}
      </Stack>
    </nav>
  );
}
