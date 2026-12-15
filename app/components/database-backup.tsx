/**
 * «Налаштування» → «Імпорт і копія» → «Резервна копія бази» (лише власник; маршрут pages/settings-backup.tsx).
 * Стан, завантаження, перевірка й відновлення — через fetch до ресурсного маршруту (у вбудованому застосунку App Bridge
 * додає токен сесії до fetch того самого походження; звичайне посилання його не мало б). Файл копії завантажується
 * як Blob і зберігається посиланням «Зберегти файл» (iPhone: «Файли»); на сервер файл надсилається сирими байтами
 * (без multipart). Компонент сам отримує стан (settings.tsx лише вставляє його у вкладку).
 */
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useRevalidator } from "react-router";
import { Banner, Button, Card, ConfirmSubmitButton, FileInput, Stack, Text, TextField } from "~/ui";
import { useHref } from "~/components/shell";
import { useLocale, useT, type Locale, type TFunction } from "~/i18n";
import { formatDateTime } from "~/lib/format";
import { BACKUP_MAX_UPLOAD_BYTES, BACKUP_PROBLEMS, RESTORE_CONFIRM_WORDS, isRestoreConfirmation, type BackupDataGroup } from "~/modules/backup/format";
import type { BackupVerifyReport } from "~/modules/backup/reader.server";
import type { RestoreOutcome, TableCount } from "~/modules/backup/restore.server";
import type { BackupPageState } from "~/modules/backup/status.server";

type ErrorBody = { ok: false; error?: string; problem?: string; refusal?: string };

function formatSize(bytes: number, locale: Locale, t: TFunction): string {
  const nf = new Intl.NumberFormat(locale === "uk" ? "uk-UA" : "en-GB", { maximumFractionDigits: 1 });
  if (bytes < 1024 * 1024) return t("backup.size.kb", { value: nf.format(Math.max(0.1, bytes / 1024)) });
  return t("backup.size.mb", { value: nf.format(bytes / (1024 * 1024)) });
}

function formatCount(n: number, locale: Locale): string {
  return new Intl.NumberFormat(locale === "uk" ? "uk-UA" : "en-GB").format(n);
}

/** Групи даних без повторів (у порядку переліку) → «замовлення, склад і виробництво». */
function groupsText(rows: TableCount[], t: TFunction): string {
  const seen: BackupDataGroup[] = [];
  for (const r of rows) if (!seen.includes(r.group)) seen.push(r.group);
  return seen.map((g) => t(`backup.group.${g}`)).join(", ");
}

/** Текст причини з відповіді маршруту (ключ i18n відповіді або загальний). */
function problemText(body: { problem?: string; table?: string }, t: TFunction, locale: Locale): string {
  const p = body.problem && (BACKUP_PROBLEMS as readonly string[]).includes(body.problem) ? body.problem : "corrupted";
  const text = t(`backup.problem.${p}`, { size: formatSize(BACKUP_MAX_UPLOAD_BYTES, locale, t) });
  return body.table ? `${text} ${t("backup.problem.table", { table: body.table })}` : text;
}

async function readJson<T>(response: Response): Promise<T | null> {
  try {
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

/** Помилка відповіді, що не є JSON маршруту (переадресація входу, 401, збій). */
function transportError(response: Response): string {
  if (response.type === "opaqueredirect" || response.status === 401 || (response.status >= 300 && response.status < 400)) return "backup.error.session";
  return "backup.error.generic";
}

function errorKey(body: ErrorBody | null, response: Response): string {
  if (body?.error && body.error.startsWith("backup.")) return body.error;
  return transportError(response);
}

function DownloadSection({ state, onDownloaded }: { state: BackupPageState | null; onDownloaded: () => void }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ url: string; name: string; size: number } | null>(null);
  useEffect(() => () => {
    if (saved) URL.revokeObjectURL(saved.url);
  }, [saved]);

  const download = async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      let response: Response;
      try {
        response = await window.fetch(href("settings/backup/download"), { credentials: "same-origin", redirect: "manual" });
      } catch {
        setError("backup.error.network");
        return;
      }
      if (!response.ok || !(response.headers.get("Content-Type") ?? "").includes("gzip")) {
        setError(errorKey(await readJson<ErrorBody>(response), response));
        return;
      }
      const name = response.headers.get("X-Backup-File") ?? "onetunne-backup.jsonl.gz";
      let blob: Blob;
      try {
        blob = new Blob([await response.arrayBuffer()], { type: "application/gzip" });
      } catch {
        setError("backup.error.network");
        return;
      }
      const url = URL.createObjectURL(blob);
      setSaved({ url, name, size: blob.size });
      // Спроба зберегти одразу; якщо браузер (iPhone) не дозволив без дотику — лишається кнопка «Зберегти файл».
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Журнал копії пишеться, коли сервер віддав увесь файл (мить після його отримання) — стан оновлюємо трохи пізніше.
      window.setTimeout(onDownloaded, 1500);
    } finally {
      setPending(false);
    }
  };

  const days = state?.daysSince ?? null;
  return (
    <Stack gap={3}>
      {state ? (
        <Text>
          {state.lastDownloadAt
            ? `${t("backup.last", { date: formatDateTime(state.lastDownloadAt, locale) })} · ${days === 0 ? t("backup.lastToday") : t("backup.lastDays", { days: days ?? 0 })}`
            : t("backup.never")}
        </Text>
      ) : null}
      {state?.stale ? (
        <Banner tone="warning">{state.lastDownloadAt ? t("backup.remind.stale", { days: state.remindAfterDays }) : t("backup.remind.never")}</Banner>
      ) : null}
      <div>
        <Button variant="primary" loading={pending} onClick={() => void download()}>
          {t("backup.download.button")}
        </Button>
      </div>
      {error ? <Banner tone="critical">{t(error)}</Banner> : null}
      {saved ? (
        <Banner tone="success">
          <Stack gap={2}>
            <Text>{t("backup.download.ready", { name: saved.name, size: formatSize(saved.size, locale, t) })}</Text>
            <div>
              <a className="ot-button ot-button--secondary ot-button--md" href={saved.url} download={saved.name}>
                <span className="ot-button__label">{t("backup.download.save")}</span>
              </a>
            </div>
          </Stack>
        </Banner>
      ) : null}
      <Text variant="body-sm" tone="subdued">
        {t("backup.download.privacy")}
      </Text>
      <Text variant="body-sm" tone="subdued">
        {t("backup.download.iphone")}
      </Text>
    </Stack>
  );
}

function VerifyResult({ report }: { report: BackupVerifyReport }) {
  const t = useT();
  const locale = useLocale();
  if (!report.ok || !report.file) {
    return (
      <Banner tone="critical" title={t("backup.verify.failed")}>
        {problemText(report, t, locale)}
      </Banner>
    );
  }
  const f = report.file;
  const c = report.compatibility;
  const tags = { fileTag: f.migration.tag, currentTag: c?.current?.tag ?? "—" };
  const compatible = c?.migration === "same" && c.schema;
  return (
    <Stack gap={2}>
      <Banner tone="success" title={t("backup.verify.ok")}>
        <Stack gap={1}>
          <Text>{t("backup.verify.summary", { date: formatDateTime(f.createdAt, locale), tables: f.tables, rows: formatCount(f.rows, locale) })}</Text>
          {f.highlights.length > 0 ? (
            <Text variant="body-sm">{f.highlights.map((h) => t(`backup.highlight.${h.table}`, { count: formatCount(h.rows, locale) })).join(" · ")}</Text>
          ) : null}
          {f.shop ? <Text variant="body-sm">{t("backup.verify.shop", { shop: f.shop })}</Text> : null}
        </Stack>
      </Banner>
      {c ? (
        <Banner tone={compatible ? "info" : "warning"}>
          {c.migration !== "same" ? t(`backup.compat.${c.migration}`, tags) : c.schema ? t("backup.compat.same", tags) : t("backup.compat.schema")}
        </Banner>
      ) : null}
    </Stack>
  );
}

function VerifySection({ maxBytes }: { maxBytes: number }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const [file, setFile] = useState<File | null>(null);
  const [pending, setPending] = useState(false);
  const [report, setReport] = useState<BackupVerifyReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const verify = async () => {
    if (!file || pending) return;
    setPending(true);
    setError(null);
    setReport(null);
    try {
      const response = await window.fetch(href("settings/backup/verify"), {
        method: "POST",
        credentials: "same-origin",
        redirect: "manual",
        headers: { "Content-Type": "application/gzip" },
        body: file,
      });
      const body = await readJson<Record<string, unknown>>(response);
      const loose = body as ErrorBody | null;
      if (body && typeof body.ok === "boolean" && typeof body.compressedBytes === "number") setReport(body as unknown as BackupVerifyReport);
      else if (loose?.error === "backup.error.file") {
        setReport({ ok: false, problem: (loose.problem ?? "corrupted") as BackupVerifyReport["problem"], compressedBytes: 0, decompressedBytes: 0 });
      } else setError(errorKey(loose, response));
    } catch {
      setError("backup.error.network");
    } finally {
      setPending(false);
    }
  };

  return (
    <Card title={t("backup.verify.title")} description={t("backup.verify.body")} titleAs="h3">
      <Stack gap={3}>
        <FileInput
          label={t("backup.verify.file")}
          name="backupVerifyFile"
          accept=".gz"
          maxBytes={maxBytes}
          buttonLabel={t("backup.file.choose")}
          changeLabel={t("backup.file.change")}
          emptyLabel={t("backup.file.none")}
          tooLargeMessage={() => t("backup.file.tooLarge", { size: formatSize(maxBytes, locale, t) })}
          helpText={t("backup.limit", { size: formatSize(maxBytes, locale, t) })}
          onFileChange={(f) => {
            setFile(f);
            setReport(null);
            setError(null);
          }}
        />
        <div>
          <Button loading={pending} disabled={!file} onClick={() => void verify()}>
            {t("backup.verify.button")}
          </Button>
        </div>
        {error ? <Banner tone="critical">{t(error)}</Banner> : null}
        {report ? <VerifyResult report={report} /> : null}
      </Stack>
    </Card>
  );
}

function RestoreSection({ state, onRestored }: { state: BackupPageState; onRestored: () => void }) {
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const word = RESTORE_CONFIRM_WORDS[locale] ?? RESTORE_CONFIRM_WORDS.uk;
  const [file, setFile] = useState<File | null>(null);
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<RestoreOutcome | null>(null);
  const maxBytes = state.maxUploadBytes;

  if (!state.restore.empty) {
    return (
      <Card title={t("backup.restore.title")} titleAs="h3">
        <Text>{t("backup.restore.unavailable", { groups: groupsText(state.restore.blocking, t) })}</Text>
      </Card>
    );
  }

  const restore = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!file || pending || !isRestoreConfirmation(typed)) return;
    setPending(true);
    setError(null);
    setOutcome(null);
    try {
      const response = await window.fetch(`${href("settings/backup/restore")}?confirm=${encodeURIComponent(typed.trim())}`, {
        method: "POST",
        credentials: "same-origin",
        redirect: "manual",
        headers: { "Content-Type": "application/gzip" },
        body: file,
      });
      const body = await readJson<Record<string, unknown>>(response);
      const loose = body as ErrorBody | null;
      if (body && (body.ok === true || (body.ok === false && typeof body.refusal === "string"))) {
        const result = body as unknown as RestoreOutcome;
        setOutcome(result);
        if (result.ok) onRestored();
      } else if (loose?.error === "backup.error.file") {
        setOutcome({ ok: false, refusal: "file", problem: (loose.problem ?? "corrupted") as Extract<RestoreOutcome, { refusal: "file" }>["problem"] });
      } else setError(errorKey(loose, response));
    } catch {
      setError("backup.error.network");
    } finally {
      setPending(false);
    }
  };

  return (
    <Card title={t("backup.restore.title")} description={t("backup.restore.body")} titleAs="h3">
      <form onSubmit={(e) => void restore(e)}>
        <Stack gap={3}>
          {state.restore.replaceable.length > 0 ? (
            <Banner tone="warning">{t("backup.restore.replaceable", { groups: groupsText(state.restore.replaceable, t) })}</Banner>
          ) : null}
          <FileInput
            label={t("backup.restore.file")}
            name="backupRestoreFile"
            accept=".gz"
            maxBytes={maxBytes}
            buttonLabel={t("backup.file.choose")}
            changeLabel={t("backup.file.change")}
            emptyLabel={t("backup.file.none")}
            tooLargeMessage={() => t("backup.file.tooLarge", { size: formatSize(maxBytes, locale, t) })}
            helpText={t("backup.limit", { size: formatSize(maxBytes, locale, t) })}
            onFileChange={(f) => {
              setFile(f);
              setOutcome(null);
              setError(null);
            }}
          />
          {/* Enter у полі слова не надсилає форму в обхід діалогу підтвердження (неявне надсилання форми). */}
          <div
            onKeyDown={(e) => {
              if (e.key === "Enter") e.preventDefault();
            }}
          >
            <TextField
              label={t("backup.restore.word", { word })}
              name="backupRestoreWord"
              value={typed}
              onChange={(e) => setTyped(e.currentTarget.value)}
              helpText={t("backup.restore.wordHelp")}
              autoComplete="off"
            />
          </div>
          <div>
            <ConfirmSubmitButton
              variant="primary"
              confirmVariant="primary"
              disabled={!file || !isRestoreConfirmation(typed)}
              loading={pending}
              title={t("backup.restore.confirmTitle")}
              message={t("backup.restore.confirmMessage")}
              confirmLabel={t("backup.restore.button")}
              cancelLabel={t("common.cancel")}
            >
              {t("backup.restore.button")}
            </ConfirmSubmitButton>
          </div>
          {pending ? <Text tone="subdued">{t("backup.restore.wait")}</Text> : null}
          {error ? <Banner tone="critical">{t(error)}</Banner> : null}
          {outcome?.ok ? (
            <Banner tone="success">
              <Stack gap={1}>
                <Text>{t("backup.restore.done", { tables: outcome.tables, rows: formatCount(outcome.rows, locale), date: formatDateTime(outcome.createdAt, locale) })}</Text>
                {outcome.settled && outcome.settled.outbox + outcome.settled.confirmations + outcome.settled.bulkOperations + outcome.settled.jobs > 0 ? (
                  <Text>
                    {t("backup.restore.settled", {
                      outbox: formatCount(outcome.settled.outbox, locale),
                      confirmations: formatCount(outcome.settled.confirmations, locale),
                      bulk: formatCount(outcome.settled.bulkOperations, locale),
                      jobs: formatCount(outcome.settled.jobs, locale),
                    })}
                  </Text>
                ) : null}
                <Text>{t("backup.restore.afterSync")}</Text>
                <Text>{t("backup.restore.checkWaybills")}</Text>
              </Stack>
            </Banner>
          ) : null}
          {outcome && !outcome.ok ? (
            <Banner tone="critical" title={t("backup.restore.failed")}>
              {outcome.refusal === "file"
                ? problemText(outcome, t, locale)
                : outcome.refusal === "migration" || outcome.refusal === "schema"
                  ? outcome.compatibility.migration !== "same"
                    ? t(`backup.compat.${outcome.compatibility.migration}`, {
                        fileTag: outcome.compatibility.file.tag,
                        currentTag: outcome.compatibility.current?.tag ?? "—",
                      })
                    : t("backup.compat.schema")
                  : outcome.refusal === "not_empty"
                    ? t("backup.restore.unavailable", { groups: groupsText(outcome.blockers.blocking, t) })
                    : t(`backup.refusal.${outcome.refusal}`, { word })}
            </Banner>
          ) : null}
        </Stack>
      </form>
    </Card>
  );
}

/** Блок «Резервна копія бази» (лише власник — сервер також перевіряє кожну дію). */
export function DatabaseBackupCard() {
  const t = useT();
  const href = useHref();
  const revalidator = useRevalidator();
  const [state, setState] = useState<BackupPageState | null>(null);
  const [loadError, setLoadError] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const response = await window.fetch(href("settings/backup/status"), { credentials: "same-origin", redirect: "manual", headers: { Accept: "application/json" } });
      const body = await readJson<BackupPageState & { ok: boolean }>(response);
      if (response.ok && body?.ok) {
        setState(body);
        setLoadError(false);
      } else setLoadError(true);
    } catch {
      setLoadError(true);
    }
    // href стабільний у межах сторінки (basePath оболонки).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <Card title={t("backup.title")} description={t("backup.body")}>
      <Stack gap={4}>
        {!state && !loadError ? <Text tone="subdued">{t("backup.loading")}</Text> : null}
        {loadError ? <Banner tone="critical">{t("backup.statusError")}</Banner> : null}
        <DownloadSection state={state} onDownloaded={() => void refresh()} />
        <VerifySection maxBytes={state?.maxUploadBytes ?? BACKUP_MAX_UPLOAD_BYTES} />
        {state ? (
          <RestoreSection
            state={state}
            onRestored={() => {
              void refresh();
              revalidator.revalidate();
            }}
          />
        ) : null}
      </Stack>
    </Card>
  );
}
