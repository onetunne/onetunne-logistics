/**
 * Дії з проблемою в центрі «Проблеми»: «Вирішено» і «Приховати» (з необов'язковою приміткою) — для проблем контролю
 * доставки, інтеграцій і комплектації; «Коментар» — для будь-якої відкритої проблеми. Права перевіряє сервер
 * (problems/actions.server.ts); кнопки показуються лише тим, кому дія дозволена.
 * Примітка — без персональних даних покупця (сервер додатково маскує телефони, email, номери карток).
 */
import { Form } from "react-router";
import { useT } from "~/i18n";
import { Button, Disclosure, Stack, Text, TextField } from "~/ui";

export const ISSUE_NOTE_INPUT_MAX = 500;

export interface IssueActionsProps {
  issueId: string;
  /** «Вирішено» / «Приховати» (код дозволяє, і актор має права). */
  closable: boolean;
  /** «Коментар» (актор має права змінювати проблему). */
  commentable: boolean;
  /** Поточна дія над цією проблемою (кнопки — у стані завантаження). */
  busyIntent: string | null;
}

export function IssueActions({ issueId, closable, commentable, busyIntent }: IssueActionsProps) {
  const t = useT();
  if (!closable && !commentable) return null;
  const busy = busyIntent !== null;
  return (
    <Form method="post" aria-label={t("problems.actions.label")}>
      <input type="hidden" name="issueId" value={issueId} />
      <Stack gap={2}>
        {closable ? (
          <Stack direction="horizontal" gap={2} align="center">
            <Button type="submit" name="intent" value="resolveIssue" size="sm" variant="primary" loading={busyIntent === "resolveIssue"} disabled={busy}>
              {t("problems.actions.resolve")}
            </Button>
            <Button type="submit" name="intent" value="dismissIssue" size="sm" loading={busyIntent === "dismissIssue"} disabled={busy}>
              {t("problems.actions.dismiss")}
            </Button>
          </Stack>
        ) : null}
        {commentable ? (
          <Disclosure summary={t(closable ? "problems.actions.noteOrComment" : "problems.actions.comment")}>
            <Stack gap={2}>
              <TextField
                id={`issue-note-${issueId}`}
                label={t("problems.actions.noteLabel")}
                name="note"
                multiline={3}
                maxLength={ISSUE_NOTE_INPUT_MAX}
                autoComplete="off"
                helpText={t(closable ? "problems.actions.noteHelpClose" : "problems.actions.noteHelp")}
              />
              <div>
                <Button type="submit" name="intent" value="commentIssue" size="sm" loading={busyIntent === "commentIssue"} disabled={busy}>
                  {t("problems.actions.addComment")}
                </Button>
              </div>
            </Stack>
          </Disclosure>
        ) : null}
        {closable ? (
          <Text variant="caption" tone="subdued">
            {t("problems.actions.closeHelp")}
          </Text>
        ) : null}
      </Stack>
    </Form>
  );
}
