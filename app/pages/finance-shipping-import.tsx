/**
 * Етап 6, WP5: майстер імпорту рахунків / специфікацій / кредит-нот перевізника (docs/stage6-design.md §7.3, §18.5).
 * Маршрут …/finance/shipping/import (app/routes.ts). Доступ (§14.2): loader — finance.view + роль owner (інакше 403 без
 * переадресації), action — finance.manage + роль owner (Origin сторінок перевіряє React Router); сервіси ще раз
 * перевіряють requireFinance. Тіло запиту рахується лічильником байтів ДО розбору multipart (> 10 МБ → 413).
 *
 * «1 Файл · 2 Колонки · 3 Перевірка · 4 Збереження». Файл не зберігається на сервері: браузер тримає File і надсилає
 * його на кожному кроці (запасний шлях — «Вставити CSV як текст»). Крок 3 нічого не записує; крок 4 перевіряє, що
 * SHA-256 той самий. `?replace=<id>` — «Замінити новою версією» зі сторінки рахунку (причина обов'язкова).
 * Телефон 320–390 px: одна колонка, зіставлення колонок — список карток, таблиці — картки (DataTable).
 */
import { useEffect, useMemo, useState } from "react";
import { data as routeData, Link, useFetcher, useLoaderData, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { FinanceFileInput } from "~/components/finance/file-field";
import { FinanceTabs } from "~/components/finance/finance-tabs";
import { useHref } from "~/components/shell";
import { CARRIER_DOCUMENT_KINDS, type CarrierDocumentKind } from "~/domain/finance";
import { useLocale, useT, type TFunction } from "~/i18n";
import type { Locale } from "~/i18n/types";
import { formatDateTime, formatMoney } from "~/lib/format";
import { requireFinanceOr403 } from "~/modules/finance/core/access.server";
import { financeLabelKeys } from "~/modules/finance/core/labels";
import { getFinanceSettings } from "~/modules/finance/core/settings.server";
import { carrierOptionsFor, defaultImportCarrier } from "~/modules/finance-import/carriers";
import { checkImport, inspectImport, saveImport, type CheckResult, type InspectResult, type ImportRefusalView, type SaveImportResult } from "~/modules/finance-import/import.server";
import { getCarrierInvoice } from "~/modules/finance-import/invoices.server";
import { IMPORT_MAX_FILE_BYTES } from "~/modules/finance-import/limits";
import { COLUMN_TARGETS, type CarrierImportProfile, type ChargeTypeRule, type ColumnTarget } from "~/modules/finance-import/profile";
import type { TotalDecision } from "~/modules/finance-import/rows";
import { CHARGE_TYPES } from "~/domain/finance";
import { saveImportProfile } from "~/modules/finance-import/profiles.server";
import { formFileBytes, readLimitedForm } from "~/modules/finance-import/upload.server";
import type { UploadInput } from "~/modules/finance-import/parse.server";
import { getRequestContext } from "~/server/context.server";
import { formString, toActionError } from "~/server/http.server";
import { Badge, Banner, Button, Card, Checkbox, ConfirmSubmitButton, DataTable, Disclosure, Grid, Page, Select, Stack, Text, TextField } from "~/ui";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "view");
  const sp = new URL(request.url).searchParams;
  const { value: settings } = await getFinanceSettings(ctx);
  const replaceId = sp.get("replace") ?? "";
  let replace: { invoiceId: string; invoiceNumber: string; documentKind: CarrierDocumentKind; carrierCode: string; accountRef: string } | null = null;
  if (UUID_RE.test(replaceId)) {
    try {
      const d = await getCarrierInvoice(ctx, replaceId);
      if (d.invoice.status === "active") replace = { invoiceId: d.invoice.id, invoiceNumber: d.invoice.invoiceNumber, documentKind: d.invoice.documentKind, carrierCode: d.invoice.carrierCode, accountRef: d.invoice.accountRef };
    } catch (e) {
      if (e instanceof Response) throw e;
    }
  }
  return {
    demo: ctx.mode === "demo",
    carriers: carrierOptionsFor(ctx.mode),
    defaultCarrier: defaultImportCarrier(ctx.mode),
    currencies: [...new Set([settings.reportingCurrency, ...settings.displayCurrencies])],
    reportingCurrency: settings.reportingCurrency,
    operationId: globalThis.crypto.randomUUID(),
    replace,
  };
}

export type ImportActionResult =
  | { intent: "inspect"; ok: true; inspect: InspectResult }
  | { intent: "check"; ok: true; check: CheckResult }
  | { intent: "save"; ok: true; save: SaveImportResult }
  | { intent: "saveProfile"; ok: true; version: number }
  | { intent: string; ok: false; refusal?: ImportRefusalView; error?: string; params?: Record<string, string | number> };

function json<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function uploadOf(form: FormData): Promise<UploadInput | null> {
  if (formString(form, "source") === "text") {
    const text = formString(form, "csvText");
    return text.trim() ? { kind: "text", text } : null;
  }
  const bytes = await formFileBytes(form, "file");
  return bytes && bytes.length > 0 ? { kind: "file", bytes } : null;
}

export async function action({ request }: ActionFunctionArgs) {
  const ctx = await getRequestContext(request);
  requireFinanceOr403(ctx, "manage");
  const read = await readLimitedForm(request);
  if (!read.ok) {
    if (read.status === 413) return routeData<ImportActionResult>({ intent: "upload", ok: false, refusal: { code: "file_too_large", params: { size: read.size, max: read.max } } }, { status: 413 });
    return routeData<ImportActionResult>({ intent: "upload", ok: false, error: "error.generic" }, { status: 400 });
  }
  const form = read.form;
  const intent = formString(form, "intent");
  try {
    if (intent === "saveProfile") {
      const cells = json<string[]>(formString(form, "headerCells")) ?? [];
      const mapping = json<{ sheetIndex: number; headerRow: number; profile: CarrierImportProfile; sheetName?: string }>(formString(form, "mapping"));
      if (!mapping) return { intent, ok: false, error: "financeShipping.error.mappingInvalid" } satisfies ImportActionResult;
      const r = await saveImportProfile(ctx, { carrierCode: formString(form, "carrierCode"), name: formString(form, "profileName"), headerCells: cells, sheet: mapping.sheetName ?? null, headerRow: mapping.headerRow, config: mapping.profile });
      return { intent, ok: true, version: r.version } satisfies ImportActionResult;
    }
    const upload = await uploadOf(form);
    if (!upload) return { intent, ok: false, error: "financeShipping.import.noFile" } satisfies ImportActionResult;
    const meta = json<Record<string, string>>(formString(form, "meta")) ?? {};
    const rawMeta = { carrierCode: meta.carrierCode ?? "", accountRef: meta.accountRef ?? "", documentKind: meta.documentKind ?? "", invoiceNumber: meta.invoiceNumber ?? "", invoiceDate: meta.invoiceDate ?? "", controlTotal: meta.controlTotal ?? "", controlCurrency: meta.controlCurrency ?? "" };
    if (intent === "inspect") {
      const sheetIndex = Number.parseInt(formString(form, "sheetIndex"), 10);
      const headerRow = Number.parseInt(formString(form, "headerRow"), 10);
      const r = await inspectImport(ctx, { upload, carrierCode: rawMeta.carrierCode, sheetIndex: Number.isFinite(sheetIndex) ? sheetIndex : undefined, headerRow: Number.isFinite(headerRow) ? headerRow : undefined });
      return r.ok ? ({ intent, ok: true, inspect: r } satisfies ImportActionResult) : ({ intent, ok: false, refusal: r.refusal } satisfies ImportActionResult);
    }
    const mapping = json<{ sheetIndex: number; headerRow: number; profile: unknown }>(formString(form, "mapping")) ?? { sheetIndex: -1, headerRow: 0, profile: null };
    const replaceReason = formString(form, "replaceReason").trim();
    const separateReason = formString(form, "separateReason").trim();
    const common = {
      upload,
      meta: rawMeta,
      mapping,
      replace: form.has("replace") ? { reason: replaceReason } : null,
      confirmSeparate: form.has("confirmSeparate") ? { reason: separateReason } : null,
      replaceInvoiceId: UUID_RE.test(formString(form, "replaceInvoiceId")) ? formString(form, "replaceInvoiceId") : null,
      // Рішення щодо підозрілих рядків підсумків (R4-08); сервіс перевіряє формат (validateTotalDecisions).
      totalDecisions: json<unknown>(formString(form, "totalDecisions")),
    };
    if (intent === "check") {
      const r = await checkImport(ctx, common);
      return r.ok ? ({ intent, ok: true, check: r } satisfies ImportActionResult) : ({ intent, ok: false, refusal: r.refusal } satisfies ImportActionResult);
    }
    if (intent === "save") {
      const save = await saveImport(ctx, {
        ...common,
        operationId: formString(form, "operationId"),
        expectedSha256: formString(form, "expectedSha256"),
        confirmTotalMismatch: form.has("confirmTotalMismatch"),
        replaceManual: formString(form, "replaceManual") !== "0",
      });
      return { intent, ok: true, save } satisfies ImportActionResult;
    }
    return { intent, ok: false, error: "error.generic" } satisfies ImportActionResult;
  } catch (e) {
    const r = toActionError(e);
    return { intent, ok: false, error: r.error, params: r.params } satisfies ImportActionResult;
  }
}

type Data = ReturnType<typeof useLoaderData<typeof loader>>;

interface Meta {
  carrierCode: string;
  documentKind: CarrierDocumentKind;
  invoiceNumber: string;
  invoiceDate: string;
  controlTotal: string;
  controlCurrency: string;
  accountRef: string;
}

interface Mapping {
  sheetIndex: number;
  headerRow: number;
  profile: Omit<CarrierImportProfile, "decimalSeparator"> & { decimalSeparator: CarrierImportProfile["decimalSeparator"] | null };
}

function refusalText(t: TFunction, locale: Locale, r: ImportRefusalView): string {
  const params: Record<string, string | number> = { ...r.params };
  if (typeof params.at === "string") params.at = formatDateTime(params.at, locale);
  return t(`financeShipping.refusal.${r.code}`, params);
}

export default function FinanceShippingImportPage() {
  const data = useLoaderData<typeof loader>();
  const t = useT();
  const locale = useLocale();
  const href = useHref();
  const fetcher = useFetcher<typeof action>();
  const [step, setStep] = useState(1);
  const [source, setSource] = useState<"file" | "text">("file");
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState("");
  const [meta, setMeta] = useState<Meta>({
    // Демо — тестовий перевізник (зразок містить лише його TEST-номери, R9-42).
    carrierCode: data.replace?.carrierCode ?? data.defaultCarrier,
    documentKind: data.replace?.documentKind ?? "invoice",
    invoiceNumber: data.replace?.invoiceNumber ?? "",
    invoiceDate: "",
    controlTotal: "",
    // Порожньо — валюта рядків файлу (R4-11): підсумок звіряється з рядками своєї валюти.
    controlCurrency: "",
    accountRef: data.replace?.accountRef ?? "",
  });
  const [inspect, setInspect] = useState<InspectResult | null>(null);
  const [mapping, setMapping] = useState<Mapping | null>(null);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [saved, setSaved] = useState<SaveImportResult | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [replaceMode, setReplaceMode] = useState(Boolean(data.replace));
  const [replaceReason, setReplaceReason] = useState("");
  const [separateMode, setSeparateMode] = useState(false);
  const [separateReason, setSeparateReason] = useState("");
  const [confirmMismatch, setConfirmMismatch] = useState(false);
  const [replaceManual, setReplaceManual] = useState(true);
  const [profileName, setProfileName] = useState("");
  const [profileSaved, setProfileSaved] = useState<number | null>(null);
  const [totalDecisions, setTotalDecisions] = useState<Record<string, TotalDecision>>({});
  const busy = fetcher.state !== "idle";

  useEffect(() => {
    const r = fetcher.data as ImportActionResult | undefined;
    if (!r) return;
    if (!r.ok) {
      setProblem(r.refusal ? refusalText(t, locale, r.refusal) : t(r.error ?? "error.generic", r.params));
      return;
    }
    setProblem(null);
    if (r.intent === "inspect") {
      setInspect(r.inspect);
      setMapping({ sheetIndex: r.inspect.sheetIndex, headerRow: r.inspect.headerRow, profile: r.inspect.profile });
      setCheck(null);
      setTotalDecisions({});
      setStep(2);
    } else if (r.intent === "check") {
      setCheck(r.check);
      setStep(3);
    } else if (r.intent === "save") {
      setSaved(r.save);
      if (r.save.status !== "refused") setStep(4);
      else setProblem(refusalText(t, locale, r.save.refusal));
    } else if (r.intent === "saveProfile") {
      setProfileSaved(r.version);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.data]);

  const send = (intent: string, extra: Record<string, string> = {}, overrideMeta?: Meta) => {
    const fd = new FormData();
    fd.set("intent", intent);
    fd.set("source", source);
    if (source === "file" && file) fd.set("file", file, file.name);
    if (source === "text") fd.set("csvText", text);
    fd.set("meta", JSON.stringify(overrideMeta ?? meta));
    if (mapping) {
      // Порожні правила типу витрати (щойно додані) не надсилаються — профіль їх не приймає.
      const profile = { ...mapping.profile, chargeTypeRules: mapping.profile.chargeTypeRules.filter((r) => r.text.trim() !== "") };
      fd.set("mapping", JSON.stringify({ ...mapping, profile, sheetName: inspect?.sheets[mapping.sheetIndex]?.name ?? null }));
    }
    fd.set("totalDecisions", JSON.stringify(totalDecisions));
    fd.set("operationId", data.operationId);
    if (data.replace) fd.set("replaceInvoiceId", data.replace.invoiceId);
    if (replaceMode) {
      fd.set("replace", "1");
      fd.set("replaceReason", replaceReason);
    }
    if (separateMode) {
      fd.set("confirmSeparate", "1");
      fd.set("separateReason", separateReason);
    }
    for (const [k, v] of Object.entries(extra)) fd.set(k, v);
    fetcher.submit(fd, { method: "post", encType: "multipart/form-data" });
  };
  const hasInput = source === "file" ? file !== null : text.trim() !== "";

  return (
    <Page title={t("financeShipping.import.title")} subtitle={t("financeShipping.import.subtitle")}>
      <Stack gap={4}>
        <FinanceTabs current="shipping" />
        {data.demo ? <Banner tone="info">{t(financeLabelKeys.notice("demo"))}</Banner> : null}
        <noscript>
          <Banner tone="warning">{t("financeShipping.import.jsRequired")}</Banner>
        </noscript>
        {data.replace ? <Banner tone="warning">{t("financeShipping.import.replaceBanner", { number: data.replace.invoiceNumber })}</Banner> : null}
        <StepIndicator step={step} t={t} />
        {problem ? (
          <Banner tone="critical" title={t("error.title")}>
            <p>{problem}</p>
          </Banner>
        ) : null}
        {step === 1 ? (
          <StepFile
            data={data}
            t={t}
            meta={meta}
            setMeta={setMeta}
            source={source}
            setSource={setSource}
            file={file}
            setFile={setFile}
            text={text}
            setText={setText}
            busy={busy}
            canNext={hasInput}
            onNext={() => send("inspect")}
          />
        ) : null}
        {step === 2 && inspect && mapping ? (
          <StepColumns
            key={`${inspect.sha256}:${mapping.sheetIndex}:${mapping.headerRow}`}
            t={t}
            data={data}
            inspect={inspect}
            mapping={mapping}
            setMapping={setMapping}
            busy={busy}
            onBack={() => setStep(1)}
            onReinspect={(sheetIndex, headerRow) => send("inspect", { sheetIndex: String(sheetIndex), headerRow: String(headerRow) })}
            onCheck={() => send("check")}
            profileName={profileName}
            setProfileName={setProfileName}
            profileSaved={profileSaved}
            onSaveProfile={() => send("saveProfile", { profileName, carrierCode: meta.carrierCode, headerCells: JSON.stringify(inspect.headerCells) })}
          />
        ) : null}
        {step === 3 && check ? (
          <StepCheck
            t={t}
            locale={locale}
            check={check}
            busy={busy}
            meta={meta}
            replaceMode={replaceMode}
            setReplaceMode={setReplaceMode}
            replaceReason={replaceReason}
            setReplaceReason={setReplaceReason}
            separateMode={separateMode}
            setSeparateMode={setSeparateMode}
            separateReason={separateReason}
            setSeparateReason={setSeparateReason}
            confirmMismatch={confirmMismatch}
            setConfirmMismatch={setConfirmMismatch}
            replaceManual={replaceManual}
            setReplaceManual={setReplaceManual}
            totalDecisions={totalDecisions}
            onDecide={(ref, decision) => {
              const next = { ...totalDecisions, [ref]: decision };
              setTotalDecisions(next);
              // Стан ще не застосовано в цьому виклику — рішення передаються явно.
              send("check", { totalDecisions: JSON.stringify(next) });
            }}
            onBack={() => setStep(2)}
            onRecheck={(m, extra) => {
              if (m) setMeta(m);
              // Прапорці заміни / «окремий документ» передаються явно: setState ще не застосовано в цьому виклику.
              send("check", extra ?? {}, m);
            }}
            onSave={() => send("save", { expectedSha256: check.sha256, replaceManual: replaceManual ? "1" : "0", ...(confirmMismatch ? { confirmTotalMismatch: "1" } : {}) })}
          />
        ) : null}
        {step === 4 && saved && saved.status !== "refused" ? (
          <Card>
            <Stack gap={3}>
              {saved.status === "duplicate" ? (
                <Banner tone="info">{t("financeShipping.import.duplicateOp")}</Banner>
              ) : (
                <Banner tone="success">
                  <p>{t("financeShipping.import.saved", { number: check?.invoiceNumber ?? meta.invoiceNumber, lines: saved.lines, matched: saved.matched, discrepancies: saved.discrepancies })}</p>
                  {!saved.posting ? <p>{t("financeShipping.import.savedNotPosting")}</p> : null}
                  {saved.manualReplaced > 0 ? <p>{t("financeShipping.import.manualReplaced", { n: saved.manualReplaced })}</p> : null}
                  {saved.manualKept > 0 ? <p>{t("financeShipping.import.manualKept", { n: saved.manualKept })}</p> : null}
                </Banner>
              )}
              <Stack direction="horizontal" gap={2}>
                <Button to={href(`/finance/shipping/invoices/${saved.invoiceId}`)} variant="primary">
                  {t("financeShipping.import.openInvoice")}
                </Button>
                <Button to={href("/finance/shipping/import")} reloadDocument>
                  {t("financeShipping.import.again")}
                </Button>
              </Stack>
            </Stack>
          </Card>
        ) : null}
        <Text variant="body-sm" tone="subdued">
          {t("financeShipping.page.formatNote")}
        </Text>
      </Stack>
    </Page>
  );
}

function StepIndicator({ step, t }: { step: number; t: TFunction }) {
  const steps = ["financeShipping.import.step1", "financeShipping.import.step2", "financeShipping.import.step3", "financeShipping.import.step4"] as const;
  return (
    <nav aria-label={t("financeShipping.import.steps")}>
      <Stack direction="horizontal" gap={2}>
        {steps.map((key, i) => (
          <Badge key={key} tone={i + 1 === step ? "strong" : i + 1 < step ? "success" : "outline"}>
            {`${i + 1} ${t(key)}`}
          </Badge>
        ))}
      </Stack>
    </nav>
  );
}

interface StepFileProps {
  data: Data;
  t: TFunction;
  meta: Meta;
  setMeta: (m: Meta) => void;
  source: "file" | "text";
  setSource: (s: "file" | "text") => void;
  file: File | null;
  setFile: (f: File | null) => void;
  text: string;
  setText: (s: string) => void;
  busy: boolean;
  canNext: boolean;
  onNext: () => void;
}

function StepFile({ data, t, meta, setMeta, source, setSource, file, setFile, text, setText, busy, canNext, onNext }: StepFileProps) {
  const href = useHref();
  const set = (k: keyof Meta) => (e: { target: { value: string } }) => setMeta({ ...meta, [k]: e.target.value });
  return (
    <Card>
      <Stack gap={3}>
        <Grid columns={{ xs: 1, md: 2 }} gap={3}>
          <Select label={t("financeShipping.import.carrier")} name="carrierCode" value={meta.carrierCode} onChange={set("carrierCode")} options={data.carriers.map((c) => ({ value: c, label: t(`financeShipping.carrier.${c}`) }))} disabled={Boolean(data.replace)} />
          <Select label={t("financeShipping.import.kind")} name="documentKind" value={meta.documentKind} onChange={set("documentKind")} options={CARRIER_DOCUMENT_KINDS.map((k) => ({ value: k, label: t(`financeShipping.kind.${k}`) }))} disabled={Boolean(data.replace)} />
          <TextField label={t("financeShipping.import.number")} name="invoiceNumber" value={meta.invoiceNumber} onChange={set("invoiceNumber")} helpText={t("financeShipping.import.numberHelp")} maxLength={64} disabled={Boolean(data.replace)} />
          <TextField label={t("financeShipping.import.date")} name="invoiceDate" type="date" value={meta.invoiceDate} onChange={set("invoiceDate")} />
          <TextField label={t("financeShipping.import.control")} name="controlTotal" inputMode="decimal" value={meta.controlTotal} onChange={set("controlTotal")} />
          <Select
            label={t("financeShipping.import.controlCurrency")}
            name="controlCurrency"
            value={meta.controlCurrency}
            onChange={set("controlCurrency")}
            options={[{ value: "", label: t("financeShipping.import.controlCurrencyLines") }, ...data.currencies.map((c) => ({ value: c, label: c }))]}
          />
          <TextField label={t("financeShipping.import.account")} name="accountRef" value={meta.accountRef} onChange={set("accountRef")} maxLength={64} disabled={Boolean(data.replace)} />
        </Grid>
        {source === "file" ? (
          <FinanceFileInput
            label={t("financeShipping.import.fileLabel")}
            name="file"
            maxBytes={IMPORT_MAX_FILE_BYTES}
            helpText={t("financeShipping.import.fileHelp")}
            selectedFile={file ? { name: file.name, size: file.size } : null}
            onFileChange={setFile}
          />
        ) : (
          <TextField label={t("financeShipping.import.pasteLabel")} name="csvText" multiline={8} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
        )}
        <Stack direction="horizontal" gap={2}>
          <Button variant="plain" onClick={() => setSource(source === "file" ? "text" : "file")}>
            {t(source === "file" ? "financeShipping.import.pasteToggle" : "financeShipping.import.fileToggle")}
          </Button>
          {data.demo ? (
            <>
              <Button to={href("/finance/shipping/sample?format=csv")} reloadDocument variant="plain">
                {t("financeShipping.page.sampleCsv")}
              </Button>
              <Button to={href("/finance/shipping/sample?format=xlsx")} reloadDocument variant="plain">
                {t("financeShipping.page.sampleXlsx")}
              </Button>
            </>
          ) : null}
        </Stack>
        {!canNext ? (
          <Text variant="body-sm" tone="subdued">
            {t("financeShipping.import.noFile")}
          </Text>
        ) : null}
        <div>
          <Button variant="primary" onClick={onNext} disabled={!canNext} loading={busy}>
            {t("financeShipping.import.next")}
          </Button>
        </div>
      </Stack>
    </Card>
  );
}

interface StepColumnsProps {
  t: TFunction;
  data: Data;
  inspect: InspectResult;
  mapping: Mapping;
  setMapping: (m: Mapping) => void;
  busy: boolean;
  onBack: () => void;
  onReinspect: (sheetIndex: number, headerRow: number) => void;
  onCheck: () => void;
  profileName: string;
  setProfileName: (s: string) => void;
  profileSaved: number | null;
  onSaveProfile: () => void;
}

function StepColumns({ t, data, inspect, mapping, setMapping, busy, onBack, onReinspect, onCheck, profileName, setProfileName, profileSaved, onSaveProfile }: StepColumnsProps) {
  const sheet = inspect.sheets[mapping.sheetIndex];
  const p = mapping.profile;
  const targetOf = (i: number): ColumnTarget | "none" => (COLUMN_TARGETS.find((k) => p.columns[k] === i) ?? "none") as ColumnTarget | "none";
  const setTarget = (i: number, target: ColumnTarget | "none") => {
    const columns = { ...p.columns };
    for (const k of COLUMN_TARGETS) if (columns[k] === i) columns[k] = null;
    if (target !== "none") columns[target] = i;
    setMapping({ ...mapping, profile: { ...p, columns } });
  };
  const setP = <K extends keyof Mapping["profile"]>(k: K, v: Mapping["profile"][K]) => setMapping({ ...mapping, profile: { ...p, [k]: v } });
  const header = sheet?.header ?? [];
  const width = Math.max(header.length, ...(sheet?.sample ?? []).map((r) => r.length));
  const cols = Array.from({ length: Math.min(width, 60) }, (_v, i) => i);
  // Чого бракує для «Перевірити» — показується поруч із вимкненою кнопкою (R9-42).
  const missing = [
    ...(p.columns.waybill === null ? ["waybill"] : []),
    ...(p.columns.amount === null ? ["amount"] : []),
    ...(p.decimalSeparator === null ? ["decimal"] : []),
    ...(p.columns.currency === null && !p.constCurrency ? ["currency"] : []),
  ];
  const ready = missing.length === 0;
  const [labelsText, setLabelsText] = useState(p.totalLabels.join(", "));
  const setLabels = (text: string) => {
    setLabelsText(text);
    const labels = text
      .split(/[,;\n]/)
      .map((x) => x.trim().slice(0, 60))
      .filter(Boolean)
      .slice(0, 30);
    setP("totalLabels", labels);
  };
  const rules = p.chargeTypeRules;
  const setRule = (i: number, patch: Partial<ChargeTypeRule>) => setP("chargeTypeRules", rules.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  return (
    <Card title={t("financeShipping.import.columns")}>
      <Stack gap={3}>
        {inspect.appliedProfile ? (
          <Banner tone="info">{t("financeShipping.import.appliedProfile", { name: inspect.appliedProfile.name, version: inspect.appliedProfile.version })}</Banner>
        ) : (
          <Banner tone="warning">{t("financeShipping.import.suggested")}</Banner>
        )}
        <Grid columns={{ xs: 1, md: 2 }} gap={3}>
          {inspect.sheets.length > 1 ? (
            <Select label={t("financeShipping.import.sheet")} name="sheet" value={String(mapping.sheetIndex)} onChange={(e) => onReinspect(Number(e.target.value), mapping.headerRow)} options={inspect.sheets.map((s) => ({ value: String(s.index), label: s.name || String(s.index + 1) }))} />
          ) : null}
          <Select
            label={t("financeShipping.import.headerRow")}
            name="headerRow"
            value={String(mapping.headerRow)}
            onChange={(e) => onReinspect(mapping.sheetIndex, Number(e.target.value))}
            options={Array.from({ length: 30 }, (_v, i) => ({ value: String(i + 1), label: String(i + 1) }))}
            helpText={t("financeShipping.import.headerRowHelp")}
          />
        </Grid>
        <Text variant="heading-sm">{t("financeShipping.import.preview")}</Text>
        <Stack gap={2}>
          {cols.map((i) => (
            <Card key={i}>
              <Grid columns={{ xs: 1, md: 2 }} gap={2}>
                <Stack gap={1}>
                  <Text variant="body-sm" tone="subdued">
                    {t("financeShipping.import.columnN", { n: i + 1 })}
                  </Text>
                  <Text weight="semibold">{header[i] || "—"}</Text>
                  <Text variant="body-sm" tone="subdued">
                    {(sheet?.sample ?? []).map((r) => r[i] ?? "").filter(Boolean).slice(0, 3).join(" · ") || "—"}
                  </Text>
                </Stack>
                <Select
                  label={t("financeShipping.import.columnN", { n: i + 1 })}
                  labelHidden
                  name={`col-${i}`}
                  id={`col-${i}`}
                  value={targetOf(i)}
                  onChange={(e) => setTarget(i, e.target.value as ColumnTarget | "none")}
                  options={[{ value: "none", label: t("financeShipping.target.none") }, ...COLUMN_TARGETS.map((k) => ({ value: k, label: t(`financeShipping.target.${k}`) }))]}
                />
              </Grid>
            </Card>
          ))}
        </Stack>
        <Grid columns={{ xs: 1, md: 2, lg: 3 }} gap={3}>
          <Select
            label={t("financeShipping.import.decimal")}
            name="decimal"
            required
            value={p.decimalSeparator ?? ""}
            placeholder={t("financeShipping.import.decimalChoose")}
            onChange={(e) => setP("decimalSeparator", e.target.value === "," || e.target.value === "." ? e.target.value : null)}
            options={[
              { value: ",", label: "," },
              { value: ".", label: "." },
            ]}
            helpText={t("financeShipping.import.decimalHelp")}
          />
          <Select
            label={t("financeShipping.import.thousands")}
            name="thousands"
            value={p.thousandsSeparator}
            onChange={(e) => setP("thousandsSeparator", e.target.value as CarrierImportProfile["thousandsSeparator"])}
            options={[
              { value: "", label: t("financeShipping.import.thousandsNone") },
              { value: " ", label: t("financeShipping.import.thousandsSpace") },
              { value: ".", label: "." },
              { value: ",", label: "," },
              { value: "'", label: "'" },
            ]}
          />
          <Select
            label={t("financeShipping.import.dateFormat")}
            name="dateFormat"
            value={p.dateFormat}
            onChange={(e) => setP("dateFormat", e.target.value as CarrierImportProfile["dateFormat"])}
            options={[
              { value: "dd.mm.yyyy", label: "dd.mm.yyyy" },
              { value: "yyyy-mm-dd", label: "yyyy-mm-dd" },
              { value: "excel", label: t("financeShipping.import.dateExcel") },
            ]}
          />
          <Select
            label={t("financeShipping.import.weightUnit")}
            name="weightUnit"
            value={p.weightUnit}
            onChange={(e) => setP("weightUnit", e.target.value as CarrierImportProfile["weightUnit"])}
            options={[
              { value: "kg", label: t("financeShipping.import.weightKg") },
              { value: "g", label: t("financeShipping.import.weightG") },
            ]}
          />
          <Select
            label={t("financeShipping.import.constCurrency")}
            name="constCurrency"
            value={p.constCurrency ?? ""}
            placeholder="—"
            onChange={(e) => setP("constCurrency", e.target.value || null)}
            options={data.currencies.map((c) => ({ value: c, label: c }))}
          />
          {inspect.fileKind !== "xlsx" ? (
            <Select
              label={t("financeShipping.import.csvDelimiter")}
              name="csvDelimiter"
              value={p.csvDelimiter ?? ""}
              onChange={(e) => setP("csvDelimiter", (e.target.value || null) as CarrierImportProfile["csvDelimiter"])}
              options={[
                { value: "", label: t("financeShipping.import.csvAuto") },
                { value: ";", label: ";" },
                { value: ",", label: "," },
                { value: "\t", label: t("financeShipping.import.tab") },
              ]}
            />
          ) : null}
        </Grid>
        <Checkbox label={t("financeShipping.import.withVat")} name="withVat" checked={p.amountsIncludeVat} onChange={(e) => setP("amountsIncludeVat", e.target.checked)} />
        {!p.amountsIncludeVat && p.columns.vat === null ? <Banner tone="warning">{t("financeShipping.import.vatColumnRequired")}</Banner> : null}
        <TextField
          label={t("financeShipping.import.totalLabels")}
          name="totalLabels"
          value={labelsText}
          onChange={(e) => setLabels(e.target.value)}
          helpText={t("financeShipping.import.totalLabelsHelp")}
          maxLength={1000}
        />
        <Disclosure summary={t("financeShipping.import.rules", { n: rules.length })}>
          <Stack gap={2}>
            <Text variant="body-sm" tone="subdued">
              {t("financeShipping.import.rulesHelp")}
            </Text>
            {rules.map((r, i) => (
              <Grid key={i} columns={{ xs: 1, md: 4 }} gap={2}>
                <Select
                  label={t("financeShipping.import.rule.match")}
                  name={`rule-${i}-match`}
                  value={r.match}
                  onChange={(e) => setRule(i, { match: e.target.value === "exact" ? "exact" : "contains" })}
                  options={(["contains", "exact"] as const).map((m) => ({ value: m, label: t(`financeShipping.import.rule.${m}`) }))}
                />
                <TextField label={t("financeShipping.import.rule.text")} name={`rule-${i}-text`} value={r.text} onChange={(e) => setRule(i, { text: e.target.value.slice(0, 100) })} maxLength={100} />
                <Select
                  label={t("financeShipping.import.rule.type")}
                  name={`rule-${i}-type`}
                  value={r.chargeType}
                  onChange={(e) => setRule(i, { chargeType: e.target.value as ChargeTypeRule["chargeType"] })}
                  options={CHARGE_TYPES.map((c) => ({ value: c, label: t(`financeShipping.chargeType.${c}`) }))}
                />
                <div>
                  <Button variant="plain" onClick={() => setP("chargeTypeRules", rules.filter((_r, k) => k !== i))}>
                    {t("financeShipping.import.rule.remove")}
                  </Button>
                </div>
              </Grid>
            ))}
            <div>
              <Button onClick={() => setP("chargeTypeRules", [...rules, { match: "contains", text: "", chargeType: "other" }])} disabled={rules.length >= 100}>
                {t("financeShipping.import.rule.add")}
              </Button>
            </div>
          </Stack>
        </Disclosure>
        <Grid columns={{ xs: 1, md: 2 }} gap={3}>
          <TextField label={t("financeShipping.import.profileName")} name="profileName" value={profileName} onChange={(e) => setProfileName(e.target.value)} maxLength={80} />
          <div>
            <Button onClick={onSaveProfile} disabled={!ready || !profileName.trim() || busy}>
              {t("financeShipping.import.saveProfile")}
            </Button>
          </div>
        </Grid>
        {profileSaved !== null ? <Banner tone="success">{t("financeShipping.import.profileSaved", { version: profileSaved })}</Banner> : null}
        <Stack direction="horizontal" gap={2}>
          <Button onClick={onBack}>{t("financeShipping.import.back")}</Button>
          <Button variant="primary" onClick={onCheck} disabled={!ready} loading={busy}>
            {t("financeShipping.import.check")}
          </Button>
        </Stack>
        {!ready ? (
          <Text variant="body-sm" tone="subdued">
            {t("financeShipping.import.checkDisabled", { items: missing.map((k) => t(`financeShipping.import.missing.${k}`)).join(", ") })}
          </Text>
        ) : null}
      </Stack>
    </Card>
  );
}

interface StepCheckProps {
  t: TFunction;
  locale: Locale;
  check: CheckResult;
  busy: boolean;
  meta: Meta;
  replaceMode: boolean;
  setReplaceMode: (v: boolean) => void;
  replaceReason: string;
  setReplaceReason: (v: string) => void;
  separateMode: boolean;
  setSeparateMode: (v: boolean) => void;
  separateReason: string;
  setSeparateReason: (v: string) => void;
  confirmMismatch: boolean;
  setConfirmMismatch: (v: boolean) => void;
  replaceManual: boolean;
  setReplaceManual: (v: boolean) => void;
  totalDecisions: Record<string, TotalDecision>;
  onDecide: (ref: string, decision: TotalDecision) => void;
  onBack: () => void;
  onRecheck: (meta?: Meta, extra?: Record<string, string>) => void;
  onSave: () => void;
}

function StepCheck(props: StepCheckProps) {
  const { t, locale, check, busy, meta } = props;
  const href = useHref();
  const s = check.summary;
  const m = (amount: string, currency: string) => formatMoney(amount, currency, locale);
  const noNumberAmount = Object.entries(s.noNumber.byCurrency).map(([c, a]) => m(a, c)).join(" · ") || "0";
  const refusal = check.refusal;
  const sameNumber = refusal?.code.startsWith("same_number_kind");
  const blocked = Boolean(refusal) || s.rowErrors > 0 || s.suspectedTotals > 0 || (check.controlMismatch && !props.confirmMismatch);
  const counters = useMemo(
    () =>
      [
        ["financeShipping.import.counter.matched", s.matched],
        ["financeShipping.import.counter.unmatched", s.unmatched],
        ["financeShipping.import.counter.ambiguous", s.ambiguous],
        ["financeShipping.import.counter.noNumber", s.noNumber.count],
        ["financeShipping.import.counter.discrepancies", s.discrepancies],
        ["financeShipping.import.counter.errors", s.errors],
        ["financeShipping.import.counter.duplicates", s.duplicates],
      ] as const,
    [s],
  );
  return (
    <Stack gap={4}>
      <Card title={t("financeShipping.import.step3")}>
        <Stack gap={3}>
          <Text>
            {t("financeShipping.import.counters", { matched: s.matched, unmatched: s.unmatched, noNumber: s.noNumber.count, noNumberAmount, discrepancies: s.discrepancies, errors: s.errors, duplicates: s.duplicates })}
          </Text>
          <Grid columns={{ xs: 2, md: 4, lg: 7 }} gap={2}>
            {counters.map(([key, n]) => (
              <Card key={key}>
                <Stack gap={1}>
                  <Text variant="body-sm" tone="subdued">
                    {t(key)}
                  </Text>
                  <Text variant="heading-md">{String(n)}</Text>
                </Stack>
              </Card>
            ))}
          </Grid>
          <Text variant="heading-sm">{t("financeShipping.import.totals")}</Text>
          <Text>{Object.entries(s.totalsByCurrency).map(([c, a]) => m(a, c)).join(" · ") || "—"}</Text>
          {Object.keys(s.fileTotalsByCurrency).length > 0 ? (
            <Text variant="body-sm" tone="subdued">
              {`${t("financeShipping.import.fileTotals")}: ${Object.entries(s.fileTotalsByCurrency).map(([c, a]) => m(a, c)).join(" · ")}`}
            </Text>
          ) : null}
          {s.signFlipped > 0 ? <Banner tone="info">{t("financeShipping.import.creditFlipped", { n: s.signFlipped })}</Banner> : null}
          {s.controlTotal ? (
            !check.controlMismatch ? (
              <Banner tone="success">{t("financeShipping.import.control.ok", { amount: m(s.controlTotal.amount, s.controlTotal.currency) })}</Banner>
            ) : (
              <Banner tone="warning">
                {s.controlTotal.mismatch !== null ? (
                  <p>{t("financeShipping.import.control.mismatch", { amount: m(s.controlTotal.amount, s.controlTotal.currency), lines: m(s.controlTotal.lines, s.controlTotal.currency), mismatch: m(s.controlTotal.mismatch, s.controlTotal.currency) })}</p>
                ) : null}
                {s.controlTotal.foreign ? (
                  <p>
                    {t("financeShipping.import.control.foreign", {
                      amount: m(s.controlTotal.amount, s.controlTotal.currency),
                      currency: s.controlTotal.currency,
                      foreign: Object.entries(s.controlTotal.foreign)
                        .map(([c, a]) => m(a, c))
                        .join(" · "),
                    })}
                  </p>
                ) : null}
                <Checkbox label={t("financeShipping.import.confirmMismatch")} name="confirmTotalMismatch" checked={props.confirmMismatch} onChange={(e) => props.setConfirmMismatch(e.target.checked)} />
              </Banner>
            )
          ) : null}
          {check.replaces ? (
            <Banner tone="info">
              {t("financeShipping.import.replaces", {
                number: check.replaces.invoiceNumber,
                reversed: m(check.replaces.reversedCost, check.replaces.currency ?? Object.keys(s.totalsByCurrency)[0] ?? "UAH"),
                added: m(check.replaces.newCost, check.replaces.currency ?? Object.keys(s.totalsByCurrency)[0] ?? "UAH"),
                lines: check.replaces.lines,
              })}
            </Banner>
          ) : null}
          {check.postingBy ? <Banner tone="info">{t("financeShipping.import.postingBy", { kind: t(`financeShipping.kind.${check.postingBy.kind}`), number: check.postingBy.invoiceNumber })}</Banner> : null}
          {!s.posting && !check.postingBy ? (
            <Text variant="body-sm" tone="subdued">
              {t("financeShipping.import.notPosting")}
            </Text>
          ) : null}
          {check.manualConflicts > 0 ? (
            <Banner tone="warning">
              <p>{t("financeShipping.import.manual", { n: check.manualConflicts })}</p>
              <Checkbox label={t("financeShipping.import.replaceManual")} name="replaceManual" checked={props.replaceManual} onChange={(e) => props.setReplaceManual(e.target.checked)} />
            </Banner>
          ) : null}
          {refusal ? (
            <Banner tone="critical" title={t("error.title")}>
              <Stack gap={2}>
                <p>{refusalText(t, locale, refusal)}</p>
                {refusal.invoiceId ? (
                  <p>
                    <Link to={href(`/finance/shipping/invoices/${refusal.invoiceId}`)}>{t("financeShipping.import.openExisting")}</Link>
                  </p>
                ) : null}
                {sameNumber ? (
                  <Stack gap={2}>
                    <TextField label={t("financeShipping.import.replaceReason")} name="replaceReason" value={props.replaceReason} onChange={(e) => props.setReplaceReason(e.target.value)} maxLength={300} />
                    <div>
                      <Button
                        onClick={() => {
                          props.setReplaceMode(true);
                          props.onRecheck(undefined, { replace: "1", replaceReason: props.replaceReason });
                        }}
                        disabled={!props.replaceReason.trim() || busy}
                      >
                        {t("financeShipping.import.replaceAction")}
                      </Button>
                    </div>
                  </Stack>
                ) : null}
                {refusal.code === "similar_document" ? (
                  <Stack gap={2}>
                    <div>
                      <Button onClick={() => props.onRecheck({ ...meta, documentKind: "specification", invoiceNumber: String(refusal.params.number ?? "") })} disabled={busy}>
                        {t("financeShipping.import.linkAsSpec", { number: String(refusal.params.number ?? "") })}
                      </Button>
                    </div>
                    <TextField label={t("financeShipping.import.separateReason")} name="separateReason" value={props.separateReason} onChange={(e) => props.setSeparateReason(e.target.value)} maxLength={300} />
                    <div>
                      <Button
                        onClick={() => {
                          props.setSeparateMode(true);
                          props.onRecheck(undefined, { confirmSeparate: "1", separateReason: props.separateReason });
                        }}
                        disabled={!props.separateReason.trim() || busy}
                      >
                        {t("financeShipping.import.confirmSeparate")}
                      </Button>
                    </div>
                  </Stack>
                ) : null}
              </Stack>
            </Banner>
          ) : null}
          {props.replaceMode && !sameNumber ? (
            <Stack gap={2}>
              <TextField label={t("financeShipping.import.replaceReason")} name="replaceReason" value={props.replaceReason} onChange={(e) => props.setReplaceReason(e.target.value)} maxLength={300} required />
              {refusal?.code === "reason_required" ? (
                <div>
                  <Button onClick={() => props.onRecheck(undefined, { replace: "1", replaceReason: props.replaceReason })} disabled={!props.replaceReason.trim() || busy}>
                    {t("financeShipping.import.check")}
                  </Button>
                </div>
              ) : null}
            </Stack>
          ) : null}
        </Stack>
      </Card>
      {check.suspectedTotals.length > 0 ? (
        <Card title={t("financeShipping.import.suspected.title")}>
          <Stack gap={3}>
            <Text variant="body-sm" tone="subdued">
              {t("financeShipping.import.suspected.help")}
            </Text>
            {check.suspectedTotals.map((x) => (
              <Stack key={x.ref} gap={2}>
                <Text weight="semibold">{t("financeShipping.import.suspected.row", { n: x.rowNumber, service: x.serviceName ?? "—", amount: m(x.amount, x.currency) })}</Text>
                <Text variant="body-sm" tone="subdued">
                  {t(`financeShipping.import.suspected.reason.${x.reason}`)}
                </Text>
                {x.decision ? (
                  <Badge tone={x.decision === "total" ? "neutral" : "warning"}>{t(`financeShipping.import.suspected.decided.${x.decision}`)}</Badge>
                ) : null}
                <Stack direction="horizontal" gap={2}>
                  <Button onClick={() => props.onDecide(x.ref, "total")} disabled={busy || x.decision === "total"}>
                    {t("financeShipping.import.suspected.asTotal")}
                  </Button>
                  <Button onClick={() => props.onDecide(x.ref, "charge")} disabled={busy || x.decision === "charge"}>
                    {t("financeShipping.import.suspected.asCharge")}
                  </Button>
                </Stack>
              </Stack>
            ))}
          </Stack>
        </Card>
      ) : null}
      {check.rowErrors.length > 0 ? (
        <Card title={t("financeShipping.import.rowErrors")}>
          <Stack gap={1}>
            {check.rowErrors.map((e) => (
              <Text key={`${e.sheet}:${e.rowNumber}:${e.code}`}>{`${t("financeShipping.import.row", { n: e.rowNumber })}: ${t(`financeShipping.rowError.${e.code}`)}`}</Text>
            ))}
          </Stack>
        </Card>
      ) : null}
      <Card title={t("financeShipping.import.rows")}>
        <DataTable
          caption={t("financeShipping.import.rows")}
          rows={check.rows}
          rowKey={(r) => `${r.sheet}:${r.rowNumber}`}
          columns={[
            { key: "row", header: "#", primary: true, render: (r) => `${t("financeShipping.import.row", { n: r.rowNumber })} · ${r.waybill ?? "—"}` },
            { key: "code", header: t("financeShipping.col.status"), render: (r) => <Badge tone={r.code === "matched" ? "success" : r.code === "no_number" ? "neutral" : "warning"}>{t(`financeShipping.code.${r.code}`)}</Badge> },
            { key: "order", header: t("financeShipping.col.order"), render: (r) => r.orderNumber ?? "—" },
            { key: "type", header: t("financeShipping.col.kind"), render: (r) => t(`financeShipping.chargeType.${r.chargeType}`) },
            { key: "amount", header: t("financeShipping.col.total"), align: "end", render: (r) => m(r.amount, r.currency) },
            { key: "disc", header: t("financeShipping.col.open"), hideOnMobile: true, render: (r) => [...(r.duplicate ? ["duplicate_in_file"] : []), ...r.discrepancies].filter((x, i, a) => a.indexOf(x) === i).map((d) => t(financeLabelKeys.discrepancy(d as Parameters<typeof financeLabelKeys.discrepancy>[0]))).join(", ") || "—" },
          ]}
        />
      </Card>
      {check.forecastVsActual.length > 0 ? (
        <Card title={t("financeShipping.import.fva")}>
          <DataTable
            caption={t("financeShipping.import.fva")}
            rows={check.forecastVsActual}
            rowKey={(r) => r.waybillKey}
            columns={[
              { key: "order", header: t("financeShipping.col.order"), primary: true, render: (r) => r.orderNumber ?? "—" },
              { key: "basis", header: t("financeShipping.col.basis"), render: (r) => t(`financeShipping.basis.${r.basis}`) },
              { key: "fc", header: t("financeShipping.col.forecast"), align: "end", render: (r) => `≈ ${m(r.forecast, r.forecastCurrency)}` },
              { key: "actual", header: t("financeShipping.col.actual"), align: "end", render: (r) => (r.actual === null ? "—" : m(r.actual, r.actualCurrency)) },
            ]}
          />
        </Card>
      ) : null}
      <Stack direction="horizontal" gap={2}>
        <Button onClick={props.onBack}>{t("financeShipping.import.back")}</Button>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            props.onSave();
          }}
        >
          <ConfirmSubmitButton
            title={t("financeShipping.import.saveConfirmTitle")}
            message={t("financeShipping.import.saveConfirm")}
            confirmLabel={t("financeShipping.import.save")}
            cancelLabel={t("financeShipping.import.cancel")}
            variant="primary"
            disabled={blocked || busy || (props.replaceMode && !props.replaceReason.trim())}
            loading={busy}
          >
            {t("financeShipping.import.save")}
          </ConfirmSubmitButton>
        </form>
      </Stack>
    </Stack>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
