/**
 * Етап 8 (S8-3B): сторінка «Telegram» — /app|/demo/telegram (docs/stage8-design.md §5.2, §5.6, §6, §12).
 *
 * - Бот: стан (токен задано / ні — НІКОЛИ не значення; підключено; @ім'я; адреса вебхука й остання помилка — лише
 *   власнику), «Підключити бота» / «Відключити» / «Перевірити зараз» — лише власник (settings.manage І роль owner;
 *   сервіс connectTelegramBot перевіряє те саме). Публічна адреса (A1, choosePublicUrl): робочий режим — SHOPIFY_APP_URL;
 *   демо — RENDER_EXTERNAL_URL (Render задає сам), origin запиту — лише локально (немає RENDER_EXTERNAL_URL і TRUST_PROXY),
 *   бо за проксі хост і протокол запиту приходять від клієнта (X-Forwarded-*); не https → «потрібна адреса HTTPS».
 *   Демо з токеном, але без DEMO_PASSWORD (кожен відвідувач — «власник»): ці три дії сервер відхиляє, кнопки вимкнено
 *   (realBotBlock); симулятор працює.
 * - «Мій Telegram»: одноразовий код (createLinkCode; показується лише в результаті дії, у базі — SHA-256), посилання
 *   t.me (коли ім'я бота відоме), строк дії (Київ), інструкція; моя прив'язка й «Відв'язати» (unlinkOwn).
 * - Мої сповіщення: перемикачі типів, видимих актору, і час / день щоденного звіту (лише власник) — updateNotificationPrefs (S8-3A) з
 *   expectedVersion (версія прив'язки); тихі години QUIET_HOURS (Київ) — без звуку, не затримуються.
 * - Правила бота (власник): enabled, personalData (on_request | off), allowStaff — updateSetting("telegram", …,
 *   expectedVersion); підказка: після видалення застосунку з Shopify бот вимикається сам — після повторного встановлення
 *   власник вмикає його тут.
 * - «Що вміє бот»: коротка інструкція BotFather / Render — лише власнику.
 * - Прив'язані облікові записи (власник, staff.manage): роль, мітка, дати, стан; «Вимкнути» / «Увімкнути» (власний рядок —
 *   без «Вимкнути», сервер теж відмовляє); попередження: видалення працівника в Shopify не вимикає його Telegram.
 * - Демо: посилання на симулятор чату (/demo/telegram/simulator).
 *
 * Права перевіряє СЕРВЕР (дії нижче й сервіси links.server / setup.server / settings.server); інтерфейс лише ховає кнопки.
 * Дані сторінки — без токена, секрету вебхука, адрес чатів і персональних даних покупців.
 */
import { Form, useActionData, useLoaderData, useNavigation, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import type { ReactNode } from "react";
import { ZodError } from "zod";
import { useHref } from "~/components/shell";
import { can, ForbiddenError, type Actor } from "~/domain/permissions";
import { useLocale, useT, type TFunction } from "~/i18n";
import { getEnv } from "~/lib/env.server";
import { DomainError, NotFoundError } from "~/lib/errors";
import { formatDateTime } from "~/lib/format";
import {
  DAILY_REPORT_DAYS,
  LINK_ACTOR_ID_RE,
  PERSONAL_DATA_MODES,
  type DailyReportDay,
  type NotificationType,
  type PersonalDataMode,
} from "~/modules/messenger/constants";
import { createLinkCode, disableLink, enableLink, listLinks, unlinkOwn, type LinkListItem } from "~/modules/messenger/links.server";
import { updateNotificationPrefs, type NotificationPrefsPatch } from "~/modules/messenger/notifications/prefs.server";
import { prefEnabled, QUIET_HOURS, visibleNotificationTypes } from "~/modules/messenger/notifications/types";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import {
  connectTelegramBot,
  disconnectTelegramBot,
  telegramBotToken,
  telegramStatus,
  telegramStatusMessage,
  telegramWebhookUrl,
} from "~/modules/telegram/setup.server";
import { getRequestContext } from "~/server/context.server";
import { formString, toActionError } from "~/server/http.server";
import type { AppMode, RequestContext } from "~/server/types";
import {
  Badge,
  Banner,
  Button,
  Card,
  Checkbox,
  ConfirmSubmitButton,
  DataTable,
  Disclosure,
  InlineCode,
  KeyValueList,
  Page,
  Select,
  Stack,
  Text,
  TextField,
  type DataTableColumn,
} from "~/ui";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Префікс полів перемикачів сповіщень: notify.<тип> (прапорець без value — браузер надсилає "on"). */
const NOTIFY_FIELD = "notify.";
/** Шлях симулятора відносно /demo (маршрут існує лише в демо — app/routes.ts). */
export const SIMULATOR_PATH = "telegram/simulator";

// ---------------------------------------------------------------- правила доступу (сервер)

/** Підключення бота, жива перевірка й політика — лише власник (settings.manage І роль owner, як assertOwner у setup.server). */
export function isBotOwner(actor: Actor): boolean {
  return actor.role === "owner" && can(actor, "settings.manage");
}

/** Список усіх прив'язок і вимкнення / ввімкнення — власник із staff.manage (те саме правило, що listLinks / disableLink). */
export function canManageLinks(actor: Actor): boolean {
  return actor.role === "owner" && can(actor, "staff.manage");
}

/**
 * Типи сповіщень, які актор бачить і може вмикати, — ПРАВИЛА S8-3A (notifications/types.ts: аудиторія owner — лише роль
 * owner, потрібний дозвіл обов'язковий): «підроблений» працівник із дозволами власника бачить те саме, що працівник.
 */
export function notificationTypesFor(actor: Actor): NotificationType[] {
  return visibleNotificationTypes(actor);
}

/** Чому користувач не може створити код прив'язки (null — може). Сервіс createLinkCode однаково перевіряє своє. */
export type LinkingBlock = "unsupported" | "inactive" | "staff_not_allowed" | "link_disabled" | "bot_disabled";

export function linkingBlock(
  actor: Actor,
  policy: { enabled: boolean; allowStaff: boolean },
  mine: Pick<LinkListItem, "status"> | null,
): LinkingBlock | null {
  if (actor.kind !== "user" || !LINK_ACTOR_ID_RE.test(actor.id) || actor.id === "shopify:unknown") return "unsupported";
  if (actor.permissions.size === 0) return "inactive";
  if (actor.role !== "owner" && !policy.allowStaff) return "staff_not_allowed";
  if (mine?.status === "disabled") return "link_disabled";
  if (!policy.enabled) return "bot_disabled";
  return null;
}

// ---------------------------------------------------------------- справжній бот: публічна адреса й керування (A1)

/**
 * Чи довіряє сервер проксі — те саме правило, що trustProxySetting у server.mjs: не задано, "", "false" або 0 — ні;
 * будь-яке інше значення — так (у сумнівному випадку вважаємо, що довіряє: тоді адресу із запиту не беремо).
 */
export function trustsProxy(value: string | undefined): boolean {
  const v = (value ?? "").trim();
  return v !== "" && v !== "false" && !/^0+$/.test(v);
}

/** Звідки взято публічну адресу застосунку; url null — безпечної адреси немає (підключення відмовляє). */
export interface PublicUrlChoice {
  url: string | null;
  source: "shopify_app_url" | "render_external_url" | "request" | "none";
}

/**
 * Публічна адреса застосунку для вебхука (чиста функція; значення середовища передає сервер):
 * - робочий режим — SHOPIFY_APP_URL (без змін);
 * - демо — RENDER_EXTERNAL_URL (Render задає її сам для web-сервісу, R6);
 * - origin запиту — ЛИШЕ коли RENDER_EXTERNAL_URL немає І TRUST_PROXY не задано (локальна розробка). За проксі
 *   (TRUST_PROXY=1, як у render.yaml) хост і протокол запиту беруться із заголовків X-Forwarded-Host / X-Forwarded-Proto,
 *   які надсилає клієнт: відвідувач спрямував би вебхук (разом із секретом) на свій сервер (A1). Тоді адреси немає.
 */
export function choosePublicUrl(input: {
  mode: AppMode;
  requestUrl: string;
  shopifyAppUrl?: string | undefined;
  renderExternalUrl?: string | undefined;
  trustProxy?: string | undefined;
}): PublicUrlChoice {
  if (input.mode === "production") return { url: (input.shopifyAppUrl ?? "").trim(), source: "shopify_app_url" };
  const configured = (input.renderExternalUrl ?? "").trim();
  if (configured) return { url: configured, source: "render_external_url" };
  if (trustsProxy(input.trustProxy)) return { url: null, source: "none" };
  return { url: new URL(input.requestUrl).origin, source: "request" };
}

/** Чому власник зараз не може керувати СПРАВЖНІМ ботом зі сторінки (null — може). */
export type RealBotBlock = "demo_password";

/**
 * Демо з токеном справжнього бота, але без DEMO_PASSWORD: кожен відвідувач демо — «власник», тож «Підключити бота»,
 * «Відключити» й «Перевірити зараз» відхиляє сервер (інтерфейс вимикає кнопки й пояснює чому). Симулятор працює.
 */
export function realBotBlock(input: { mode: AppMode; tokenConfigured: boolean; demoPasswordSet: boolean }): RealBotBlock | null {
  return input.mode === "demo" && input.tokenConfigured && !input.demoPasswordSet ? "demo_password" : null;
}

/** Сервер: публічна адреса за поточним середовищем (TRUST_PROXY читає й server.mjs — його немає в схемі env). */
function publicUrlFor(ctx: Pick<RequestContext, "mode">, request: Request): PublicUrlChoice {
  const env = getEnv();
  return choosePublicUrl({
    mode: ctx.mode,
    requestUrl: request.url,
    shopifyAppUrl: env.SHOPIFY_APP_URL,
    renderExternalUrl: env.RENDER_EXTERNAL_URL,
    trustProxy: process.env.TRUST_PROXY,
  });
}

function realBotBlockFor(ctx: Pick<RequestContext, "mode">, tokenConfigured: boolean): RealBotBlock | null {
  return realBotBlock({ mode: ctx.mode, tokenConfigured, demoPasswordSet: Boolean(getEnv().DEMO_PASSWORD) });
}

/** Підключити / відключити / перевірити справжнього бота: відмова ДО будь-якого запиту до Telegram. */
function requireRealBotManagement(ctx: Pick<RequestContext, "mode">): void {
  if (realBotBlockFor(ctx, telegramBotToken() !== null) !== null) throw new DomainError("telegramPage.bot.demoPasswordRequired", 403);
}

function webhookPreview(publicUrl: string | null): string | null {
  if (publicUrl === null) return null;
  try {
    return telegramWebhookUrl(publicUrl);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- loader

export async function loader({ request }: LoaderFunctionArgs) {
  const ctx = await getRequestContext(request);
  const owner = isBotOwner(ctx.actor);
  const manageLinks = canManageLinks(ctx.actor);
  const status = await telegramStatus(ctx);
  const { values, versions } = await loadSettings(ctx.db);
  const links = await listLinks(ctx);
  const policy = values.telegram;
  // listLinks: власник бачить усіх, інші — лише свої (active / disabled; активна — першою).
  const mine = links.find((l) => l.actorId === ctx.actor.id) ?? null;
  const publicUrl = owner ? publicUrlFor(ctx, request) : null;
  const types = notificationTypesFor(ctx.actor);

  return {
    mode: ctx.mode,
    role: ctx.actor.role,
    owner,
    manageLinks,
    status: {
      tokenConfigured: status.tokenConfigured,
      connected: status.connected,
      botUsername: status.botUsername,
      connectedAt: status.connectedAt,
      // Адреса вебхука, остання перевірка й код помилки — лише власнику.
      webhookUrl: owner ? status.webhookUrl : null,
      checkedAt: owner ? status.checkedAt : null,
      lastError: owner && status.lastErrorCode ? telegramStatusMessage(status.lastErrorCode) : null,
    },
    // Лише власнику: адреса вебхука, яку попросить «Підключити бота»; urlUnknown — демо за проксі без RENDER_EXTERNAL_URL;
    // block — керування справжнім ботом зараз заборонено (демо з токеном без DEMO_PASSWORD).
    connect:
      owner && publicUrl
        ? {
            webhookUrl: webhookPreview(publicUrl.url),
            urlUnknown: publicUrl.source === "none",
            block: realBotBlockFor(ctx, status.tokenConfigured),
          }
        : null,
    policy: { enabled: policy.enabled, personalData: policy.personalData, allowStaff: policy.allowStaff },
    policyVersion: owner ? versions.telegram : null,
    personalDataModes: [...PERSONAL_DATA_MODES],
    myLink: mine
      ? {
          id: mine.id,
          status: mine.status,
          label: mine.label,
          linkedAt: mine.linkedAt,
          lastSeenAt: mine.lastSeenAt,
          version: mine.version,
          // Чат недоступний (бота заблоковано / чат не знайдено): сповіщення призупинено, доки чат не напише боту.
          blockedCode: mine.blockedCode,
        }
      : null,
    linkingBlock: linkingBlock(ctx.actor, policy, mine),
    links: manageLinks
      ? links.map((l) => ({
          id: l.id,
          role: l.actorRole,
          label: l.label,
          status: l.status,
          linkedAt: l.linkedAt,
          lastSeenAt: l.lastSeenAt,
          disabledAt: l.disabledAt,
          blocked: l.blockedAt !== null,
          me: l.actorId === ctx.actor.id,
        }))
      : [],
    notifications:
      mine && mine.status === "active"
        ? {
            linkId: mine.id,
            version: mine.version,
            // Значення прив'язки поверх типових значень ролі (prefEnabled: картка комплектації замінює «Нове замовлення») — так само, як у боті.
            types: types.map((type) => ({ type, enabled: prefEnabled(mine.prefs, ctx.actor, type) })),
            // Час і день звіту — лише тому, хто отримує щоденний фінансовий звіт (власник із finance.view).
            report: types.includes("daily_finance_report") ? { time: mine.prefs.dailyReportTime, day: mine.prefs.dailyReportDay } : null,
          }
        : null,
    reportDays: [...DAILY_REPORT_DAYS],
    simulatorHref: ctx.mode === "demo" ? `/demo/${SIMULATOR_PATH}` : null,
  };
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

// ---------------------------------------------------------------- action

export const TELEGRAM_INTENTS = [
  "connect",
  "disconnect",
  "check",
  "createCode",
  "unlink",
  "savePolicy",
  "disableLink",
  "enableLink",
  "savePrefs",
] as const;
export type TelegramIntent = (typeof TELEGRAM_INTENTS)[number];

function isIntent(v: string): v is TelegramIntent {
  return (TELEGRAM_INTENTS as readonly string[]).includes(v);
}

/** Одноразовий код — лише у відповіді дії (не в даних сторінки, не в журналі). */
export interface CodeResult {
  code: string;
  expiresAt: Date;
  deepLink: string | null;
  botUsername: string | null;
}

export interface ConnectResult {
  botUsername: string;
  webhookUrl: string;
  canJoinGroups: boolean | null;
  warnings: Array<{ key: string; code: string }>;
}

export interface LiveResult {
  webhookSet: boolean;
  webhookMatches: boolean;
  pendingUpdateCount: number;
  lastDeliveryErrorAt: Date | null;
}

export type TelegramActionResult =
  | {
      ok: true;
      intent: TelegramIntent;
      message: string;
      params?: Record<string, string | number>;
      extra?: string[];
      tone?: "success" | "info" | "warning" | "critical";
      code?: CodeResult;
      connect?: ConnectResult;
      live?: LiveResult;
    }
  | { ok: false; intent: TelegramIntent | ""; error: string; params?: Record<string, string | number>; fieldErrors?: Record<string, string> };

function versionOf(form: FormData, name: string): number {
  const raw = formString(form, name).trim();
  if (!/^\d{1,9}$/.test(raw)) throw new DomainError("error.validation", 400);
  return Number(raw);
}

function linkIdOf(form: FormData): string {
  const id = formString(form, "linkId");
  if (!UUID_RE.test(id)) throw new NotFoundError("messenger_link");
  return id;
}

function requireBotOwner(actor: Actor): void {
  if (!isBotOwner(actor)) throw new ForbiddenError("settings.manage");
}

function requireLinkManager(actor: Actor): void {
  if (!canManageLinks(actor)) throw new ForbiddenError("staff.manage");
}

type Ok = Omit<Extract<TelegramActionResult, { ok: true }>, "intent" | "ok">;

async function runIntent(ctx: RequestContext, request: Request, intent: TelegramIntent, form: FormData): Promise<Ok> {
  switch (intent) {
    case "connect": {
      requireBotOwner(ctx.actor);
      requireRealBotManagement(ctx);
      const target = publicUrlFor(ctx, request);
      if (target.url === null) {
        // Демо за проксі без RENDER_EXTERNAL_URL: адресу із запиту (X-Forwarded-*) не беремо — жодного запиту до Telegram.
        if (telegramBotToken() === null) throw new DomainError("bot.telegram.setup.noToken", 409);
        throw new DomainError("telegramPage.bot.publicUrlUnknownDemo", 409);
      }
      const r = await connectTelegramBot(ctx, { publicUrl: target.url });
      return {
        message: "telegramPage.bot.connected",
        params: { bot: `@${r.botUsername}` },
        tone: r.warnings.length > 0 || r.canJoinGroups === true ? "warning" : "success",
        connect: { botUsername: r.botUsername, webhookUrl: r.webhookUrl, canJoinGroups: r.canJoinGroups, warnings: r.warnings.map((w) => ({ key: w.key, code: w.code })) },
      };
    }
    case "disconnect": {
      requireBotOwner(ctx.actor);
      requireRealBotManagement(ctx);
      const r = await disconnectTelegramBot(ctx);
      return { message: "telegramPage.bot.disconnected", extra: r.webhookRemoved ? [] : ["telegramPage.bot.disconnectedNoToken"], tone: "success" };
    }
    case "check": {
      requireBotOwner(ctx.actor);
      requireRealBotManagement(ctx);
      const s = await telegramStatus(ctx, { live: true });
      if (!s.tokenConfigured || !s.live) throw new DomainError("bot.telegram.setup.noToken", 409);
      const live: LiveResult = {
        webhookSet: s.live.webhookSet,
        webhookMatches: s.live.webhookMatches,
        pendingUpdateCount: s.live.pendingUpdateCount,
        lastDeliveryErrorAt: s.live.lastDeliveryErrorAt,
      };
      if (s.live.code === null) return { message: "telegramPage.bot.checkOk", params: { count: s.live.pendingUpdateCount }, tone: "success", live };
      const m = telegramStatusMessage(s.live.code);
      return { message: m.key, params: m.params, tone: "warning", live };
    }
    case "createCode": {
      const { values } = await loadSettings(ctx.db);
      const mine = (await listLinks(ctx)).find((l) => l.actorId === ctx.actor.id) ?? null;
      const block = linkingBlock(ctx.actor, values.telegram, mine);
      if (block) throw new DomainError(`telegramPage.my.blocked.${block}`, 403);
      const created = await createLinkCode(ctx);
      const status = await telegramStatus(ctx);
      return {
        message: "telegramPage.code.created",
        tone: "success",
        code: { code: created.code, expiresAt: created.expiresAt, deepLink: created.deepLink, botUsername: status.botUsername },
      };
    }
    case "unlink": {
      await unlinkOwn(ctx, linkIdOf(form));
      return { message: "telegramPage.my.unlinked", tone: "success" };
    }
    case "savePolicy": {
      requireBotOwner(ctx.actor);
      const expectedVersion = versionOf(form, "expectedVersion");
      const personalData = formString(form, "personalData");
      const r = await updateSetting(
        ctx.db,
        ctx.actor,
        "telegram",
        { enabled: form.has("enabled"), personalData, allowStaff: form.has("allowStaff") },
        expectedVersion,
      );
      if (!r.ok) throw new PolicyValidationError(r.fieldErrors);
      return { message: "telegramPage.policy.saved", tone: "success" };
    }
    case "disableLink": {
      requireLinkManager(ctx.actor);
      const linkId = linkIdOf(form);
      // Власний доступ власник не вимикає (інакше відрізав би себе); свій Telegram від'єднує «Відв'язати».
      if ((await listLinks(ctx)).some((l) => l.id === linkId && l.actorId === ctx.actor.id)) {
        throw new DomainError("telegramPage.links.ownDisableRefused", 409);
      }
      await disableLink(ctx, linkId);
      return { message: "telegramPage.links.disabledDone", tone: "success" };
    }
    case "enableLink": {
      requireLinkManager(ctx.actor);
      await enableLink(ctx, linkIdOf(form));
      return { message: "telegramPage.links.enabledDone", tone: "success" };
    }
    case "savePrefs": {
      const linkId = linkIdOf(form);
      const expectedVersion = versionOf(form, "expectedVersion");
      // Лише типи, видимі актору (інші поля форми ігноруються); сервіс S8-3A однаково відмовляє на недоступний тип.
      const types = notificationTypesFor(ctx.actor);
      const enabled: Partial<Record<NotificationType, boolean>> = {};
      for (const type of types) enabled[type] = form.has(`${NOTIFY_FIELD}${type}`);
      const patch: NotificationPrefsPatch = { enabled };
      // Час і день щоденного звіту — лише тому, хто його отримує (власник із finance.view).
      if (types.includes("daily_finance_report")) {
        if (form.has("dailyReportTime")) patch.dailyReportTime = formString(form, "dailyReportTime").trim();
        if (form.has("dailyReportDay")) patch.dailyReportDay = formString(form, "dailyReportDay") as DailyReportDay;
      }
      await updateNotificationPrefs(ctx, linkId, patch, { expectedVersion });
      return { message: "telegramPage.notify.saved", tone: "success" };
    }
  }
}

/** Недійсне значення політики (zod settings) → помилка перевірки з полями. */
class PolicyValidationError extends Error {
  constructor(readonly fieldErrors: Record<string, string>) {
    super("policy validation");
  }
}

export async function action({ request }: ActionFunctionArgs): Promise<TelegramActionResult> {
  const ctx = await getRequestContext(request);
  const form = await request.formData();
  const intent = formString(form, "intent");
  if (!isIntent(intent)) return { ok: false, intent: "", error: "error.generic" };
  try {
    return { ok: true, intent, ...(await runIntent(ctx, request, intent, form)) };
  } catch (e) {
    if (e instanceof PolicyValidationError) return { ok: false, intent, error: "error.validation", fieldErrors: e.fieldErrors };
    if (e instanceof NotFoundError) return { ok: false, intent, error: "telegramPage.error.linkNotFound" };
    if (e instanceof ZodError) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of e.issues) fieldErrors[issue.path.join(".")] ??= issue.message;
      return { ok: false, intent, error: "error.validation", fieldErrors };
    }
    return { ...toActionError(e), intent };
  }
}

// ---------------------------------------------------------------- сторінка

export default function TelegramPage() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const t = useT();
  return (
    <Page title={t("telegramPage.title")} subtitle={t("telegramPage.subtitle")}>
      <Stack gap={4}>
        <ResultBanner result={result} />
        {data.simulatorHref ? (
          <Banner tone="info" title={t("telegramPage.demo.title")}>
            <Stack gap={2}>
              <p>{t("telegramPage.demo.body")}</p>
              <div>
                <Button to={data.simulatorHref} variant="primary">
                  {t("telegramPage.demo.open")}
                </Button>
              </div>
            </Stack>
          </Banner>
        ) : null}
        <BotCard data={data} />
        <MyTelegramCard data={data} result={result} />
        {data.notifications ? <NotificationsCard data={data} result={result} /> : null}
        {data.owner && data.policyVersion !== null ? <PolicyCard data={data} result={result} /> : null}
        {data.manageLinks ? <LinksCard data={data} /> : null}
        <AboutCard data={data} />
      </Stack>
    </Page>
  );
}

function ResultBanner({ result }: { result: TelegramActionResult | undefined }) {
  const t = useT();
  if (!result) return null;
  if (!result.ok) {
    const fieldErrors = Object.keys(result.fieldErrors ?? {});
    return (
      <Banner tone="critical" title={t("error.title")}>
        <p>{t(result.error, result.params)}</p>
        {fieldErrors.length > 0 ? <p>{t("telegramPage.error.fields", { fields: fieldErrors.map((f) => fieldLabel(t, f)).join(", ") })}</p> : null}
      </Banner>
    );
  }
  // Результат коду прив'язки показується в картці «Мій Telegram».
  if (result.code) return null;
  return (
    <Banner tone={result.tone ?? "success"}>
      <p>{t(result.message, result.params)}</p>
      {result.extra?.map((key) => (
        <p key={key}>{t(key, result.params)}</p>
      ))}
      {result.connect?.warnings.map((w) => (
        <p key={w.key}>{t(w.key, { code: w.code })}</p>
      ))}
      {result.connect?.canJoinGroups === true ? <p>{t("telegramPage.bot.joinGroupsWarning")}</p> : null}
      {result.live ? <LiveDetails live={result.live} /> : null}
    </Banner>
  );
}

function fieldLabel(t: TFunction, field: string): string {
  switch (field) {
    case "dailyReportTime":
      return t("telegramPage.notify.reportTime");
    case "dailyReportDay":
      return t("telegramPage.notify.reportDay");
    case "personalData":
      return t("telegramPage.policy.personalData");
    default:
      return field;
  }
}

function LiveDetails({ live }: { live: LiveResult }) {
  const t = useT();
  const locale = useLocale();
  return (
    <>
      <p>{t("telegramPage.bot.livePending", { count: live.pendingUpdateCount })}</p>
      {live.lastDeliveryErrorAt ? <p>{t("telegramPage.bot.liveLastError", { time: formatDateTime(live.lastDeliveryErrorAt, locale) })}</p> : null}
    </>
  );
}

function BotLink({ username }: { username: string }) {
  return (
    <a href={`https://t.me/${username}`} target="_blank" rel="noopener noreferrer">
      @{username}
    </a>
  );
}

function BotCard({ data }: { data: LoaderData }) {
  const t = useT();
  const locale = useLocale();
  const busy = useNavigation().state !== "idle";
  const { status } = data;
  // Демо з токеном без DEMO_PASSWORD: керувати справжнім ботом не можна (сервер теж відмовляє).
  const blocked = data.connect?.block != null;
  const items: Array<{ key: string; label: string; value: ReactNode }> = [
    {
      key: "token",
      label: t("telegramPage.bot.token"),
      value: status.tokenConfigured ? <Badge tone="success">{t("telegramPage.bot.tokenSet")}</Badge> : <Badge tone="outline">{t("telegramPage.bot.tokenMissing")}</Badge>,
    },
    {
      key: "connection",
      label: t("telegramPage.bot.connection"),
      value: status.connected ? <Badge tone="success">{t("telegramPage.bot.connectedBadge")}</Badge> : <Badge tone="outline">{t("telegramPage.bot.notConnectedBadge")}</Badge>,
    },
    { key: "bot", label: t("telegramPage.bot.name"), value: status.botUsername ? <BotLink username={status.botUsername} /> : "—" },
  ];
  if (status.connectedAt) items.push({ key: "connectedAt", label: t("telegramPage.bot.connectedAt"), value: formatDateTime(status.connectedAt, locale) });
  if (data.owner) {
    items.push({ key: "webhook", label: t("telegramPage.bot.webhook"), value: status.webhookUrl ? <InlineCode>{status.webhookUrl}</InlineCode> : "—" });
    if (status.checkedAt) items.push({ key: "checked", label: t("telegramPage.bot.checkedAt"), value: formatDateTime(status.checkedAt, locale) });
    if (status.lastError) items.push({ key: "error", label: t("telegramPage.bot.lastError"), value: t(status.lastError.key, status.lastError.params) });
  }
  return (
    <Card title={t("telegramPage.bot.title")} description={t("telegramPage.bot.description")}>
      <Stack gap={4}>
        {!status.tokenConfigured ? (
          <Banner tone="warning" title={t("telegramPage.bot.noTokenTitle")}>
            <p>{t(data.owner ? "telegramPage.bot.noTokenOwner" : "telegramPage.bot.noTokenStaff")}</p>
            {data.mode === "demo" ? <p>{t("telegramPage.bot.noTokenDemo")}</p> : null}
          </Banner>
        ) : null}
        <KeyValueList items={items} />
        {data.owner && data.connect ? (
          <Stack gap={3}>
            <ConnectNote mode={data.mode} connect={data.connect} />
            <Stack direction="horizontal" gap={2} wrap>
              <Form method="post">
                <input type="hidden" name="intent" value="connect" />
                <Button type="submit" variant="primary" loading={busy} disabled={blocked || !status.tokenConfigured || !data.connect.webhookUrl}>
                  {status.connected ? t("telegramPage.bot.reconnect") : t("telegramPage.bot.connect")}
                </Button>
              </Form>
              <Form method="post">
                <input type="hidden" name="intent" value="check" />
                <Button type="submit" loading={busy} disabled={blocked || !status.tokenConfigured}>
                  {t("telegramPage.bot.check")}
                </Button>
              </Form>
              {status.connected ? (
                <Form method="post">
                  <ConfirmSubmitButton
                    title={t("telegramPage.bot.disconnectTitle")}
                    message={
                      <Stack gap={2}>
                        <Text>{t("telegramPage.bot.disconnectConfirm")}</Text>
                        <Text>{t("telegramPage.bot.disconnectPauseHint")}</Text>
                      </Stack>
                    }
                    confirmLabel={t("telegramPage.bot.disconnect")}
                    cancelLabel={t("common.cancel")}
                    variant="critical"
                    name="intent"
                    value="disconnect"
                    loading={busy}
                    disabled={blocked}
                  >
                    {t("telegramPage.bot.disconnect")}
                  </ConfirmSubmitButton>
                </Form>
              ) : null}
            </Stack>
            <Text variant="body-sm" tone="subdued">
              {t("telegramPage.bot.groupsHint")}
            </Text>
          </Stack>
        ) : null}
      </Stack>
    </Card>
  );
}

/** Що станеться після «Підключити бота» — або чому зараз не можна (демо без пароля, невідома адреса, не https). */
function ConnectNote({ mode, connect }: { mode: LoaderData["mode"]; connect: NonNullable<LoaderData["connect"]> }) {
  const t = useT();
  if (connect.block === "demo_password") {
    return (
      <Banner tone="warning" title={t("telegramPage.bot.demoPasswordTitle")}>
        <p>{t("telegramPage.bot.demoPasswordRequired")}</p>
        <p>{t("telegramPage.bot.demoPasswordSimulator")}</p>
      </Banner>
    );
  }
  if (connect.webhookUrl) {
    return (
      <Text variant="body-sm" tone="subdued">
        {t("telegramPage.bot.connectHelp", { url: connect.webhookUrl })}
      </Text>
    );
  }
  const key = connect.urlUnknown
    ? "telegramPage.bot.publicUrlUnknownDemo"
    : mode === "demo"
      ? "telegramPage.bot.httpsRequiredDemo"
      : "telegramPage.bot.httpsRequired";
  return <Banner tone="warning">{t(key)}</Banner>;
}

function MyTelegramCard({ data, result }: { data: LoaderData; result: TelegramActionResult | undefined }) {
  const t = useT();
  const locale = useLocale();
  const busy = useNavigation().state !== "idle";
  const code = result?.ok && result.intent === "createCode" ? result.code : undefined;
  const link = data.myLink;
  return (
    <Card title={t("telegramPage.my.title")} description={t("telegramPage.my.description")}>
      <Stack gap={4}>
        {link && link.status === "active" ? (
          <Stack gap={2}>
            <Stack direction="horizontal" gap={2} wrap align="center">
              <Badge tone="success">{t("telegramPage.my.linkedBadge")}</Badge>
              {link.label ? <Text>{link.label}</Text> : null}
            </Stack>
            <KeyValueList
              items={[
                { key: "linked", label: t("telegramPage.my.linkedAt"), value: formatDateTime(link.linkedAt, locale) },
                { key: "seen", label: t("telegramPage.my.lastSeen"), value: formatDateTime(link.lastSeenAt, locale) },
              ]}
            />
            <Form method="post">
              <input type="hidden" name="linkId" value={link.id} />
              <ConfirmSubmitButton
                title={t("telegramPage.my.unlinkTitle")}
                message={t("telegramPage.my.unlinkConfirm")}
                confirmLabel={t("telegramPage.my.unlink")}
                cancelLabel={t("common.cancel")}
                name="intent"
                value="unlink"
                loading={busy}
              >
                {t("telegramPage.my.unlink")}
              </ConfirmSubmitButton>
            </Form>
          </Stack>
        ) : null}
        {link && link.status === "active" && link.blockedCode ? (
          <Banner tone="warning">{t("telegramPage.my.chatBlocked", { reason: t(`telegramPage.my.chatBlockedReason.${link.blockedCode}`) })}</Banner>
        ) : null}
        {link && link.status === "disabled" ? <Banner tone="warning">{t("telegramPage.my.disabledByOwner")}</Banner> : null}
        {data.linkingBlock && data.linkingBlock !== "link_disabled" ? <Banner tone="warning">{t(`telegramPage.my.blocked.${data.linkingBlock}`)}</Banner> : null}
        {code ? <CodePanel code={code} mode={data.mode} simulatorHref={data.simulatorHref} /> : null}
        {data.linkingBlock === null ? (
          <Stack gap={2}>
            {!code ? (
              <Stack gap={1}>
                <Text variant="body-sm">{t("telegramPage.my.step1")}</Text>
                <Text variant="body-sm">{t("telegramPage.my.step2")}</Text>
                <Text variant="body-sm">{t("telegramPage.my.step3")}</Text>
              </Stack>
            ) : null}
            {link?.status === "active" ? (
              <Text variant="body-sm" tone="subdued">
                {t("telegramPage.my.relinkHint")}
              </Text>
            ) : null}
            <Form method="post">
              <input type="hidden" name="intent" value="createCode" />
              <Button type="submit" variant={link?.status === "active" ? "secondary" : "primary"} loading={busy}>
                {code ? t("telegramPage.my.newCode") : t("telegramPage.my.link")}
              </Button>
            </Form>
          </Stack>
        ) : null}
      </Stack>
    </Card>
  );
}

function CodePanel({ code, mode, simulatorHref }: { code: CodeResult; mode: LoaderData["mode"]; simulatorHref: string | null }) {
  const t = useT();
  const locale = useLocale();
  const command = `/start ${code.code}`;
  return (
    <Banner tone="success" title={t("telegramPage.code.title")}>
      <Stack gap={2}>
        <p>
          {t("telegramPage.code.label")} <InlineCode>{code.code}</InlineCode>
        </p>
        <p>{t("telegramPage.code.expires", { time: formatDateTime(code.expiresAt, locale) })}</p>
        {code.deepLink ? (
          <>
            <div>
              <a className="ot-button ot-button--primary ot-button--md" href={code.deepLink} target="_blank" rel="noopener noreferrer">
                <span className="ot-button__label">{t("telegramPage.code.open")}</span>
              </a>
            </div>
            <p>{t("telegramPage.code.openHelp")}</p>
            <p>
              {t("telegramPage.code.orSend", { bot: code.botUsername ? `@${code.botUsername}` : t("telegramPage.code.theBot") })} <InlineCode>{command}</InlineCode>
            </p>
          </>
        ) : (
          <>
            <p>
              {t("telegramPage.code.sendCommand")} <InlineCode>{command}</InlineCode>
            </p>
            <p>{t(mode === "demo" ? "telegramPage.code.noBotDemo" : "telegramPage.code.noBot")}</p>
          </>
        )}
        {mode === "demo" && simulatorHref ? (
          <p>
            {/* Без посилання t.me про «Прив'язати цей чат» уже сказав noBotDemo — не повторюємо (E17). */}
            {code.deepLink ? `${t("telegramPage.code.demoSimulator")} ` : null}
            <a href={simulatorHref}>{t("telegramPage.demo.open")}</a>
          </p>
        ) : null}
        <p>{t("telegramPage.code.once")}</p>
      </Stack>
    </Banner>
  );
}

function NotificationsCard({ data, result }: { data: LoaderData; result: TelegramActionResult | undefined }) {
  const t = useT();
  const busy = useNavigation().state !== "idle";
  const n = data.notifications;
  if (!n) return null;
  const errors = !result?.ok && result?.intent === "savePrefs" ? (result.fieldErrors ?? {}) : {};
  return (
    <Card title={t("telegramPage.notify.title")} description={t("telegramPage.notify.description")}>
      <Form method="post">
        <input type="hidden" name="intent" value="savePrefs" />
        <input type="hidden" name="linkId" value={n.linkId} />
        <input type="hidden" name="expectedVersion" value={String(n.version)} />
        <Stack gap={3}>
          {n.types.map((x) => (
            <Checkbox
              key={x.type}
              id={`notify-${x.type}`}
              name={`${NOTIFY_FIELD}${x.type}`}
              label={t(`telegramPage.notifyType.${x.type}`)}
              helpText={t(`telegramPage.notifyHelp.${x.type}`)}
              defaultChecked={x.enabled}
            />
          ))}
          {n.report ? (
            <Stack gap={2}>
              {/* Без inputMode="numeric": на цифровій клавіатурі iPhone немає «:» (E15); type="time" UI-кіт не підтримує. */}
              <TextField
                label={t("telegramPage.notify.reportTime")}
                name="dailyReportTime"
                defaultValue={n.report.time}
                pattern="([01][0-9]|2[0-3]):[0-5][0-9]"
                maxLength={5}
                placeholder="21:00"
                helpText={t("telegramPage.notify.reportTimeHelp")}
                error={errors.dailyReportTime ? t("telegramPage.notify.reportTimeInvalid") : null}
              />
              <Select
                label={t("telegramPage.notify.reportDay")}
                name="dailyReportDay"
                defaultValue={n.report.day}
                options={data.reportDays.map((d: DailyReportDay) => ({ value: d, label: t(`telegramPage.notify.day.${d}`) }))}
              />
            </Stack>
          ) : null}
          <Text variant="body-sm" tone="subdued">
            {t("telegramPage.notify.noPersonalData")}
          </Text>
          <Text variant="body-sm" tone="subdued">
            {t("telegramPage.notify.quietHours", { from: hourLabel(QUIET_HOURS.from), to: hourLabel(QUIET_HOURS.to) })}
          </Text>
          <Text variant="body-sm" tone="subdued">
            {t(data.mode === "demo" ? "telegramPage.notify.demoHint" : "telegramPage.notify.sleepHint")}
          </Text>
          <div>
            <Button type="submit" variant="primary" loading={busy}>
              {t("common.save")}
            </Button>
          </div>
        </Stack>
      </Form>
    </Card>
  );
}

/** Година тихих годин як "22:00" / "08:00" (QUIET_HOURS — цілі години за Києвом). */
function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

function PolicyCard({ data, result }: { data: LoaderData; result: TelegramActionResult | undefined }) {
  const t = useT();
  const busy = useNavigation().state !== "idle";
  const errors = !result?.ok && result?.intent === "savePolicy" ? (result.fieldErrors ?? {}) : {};
  return (
    <Card title={t("telegramPage.policy.title")} description={t("telegramPage.policy.description")}>
      <Form method="post">
        <input type="hidden" name="intent" value="savePolicy" />
        <input type="hidden" name="expectedVersion" value={String(data.policyVersion ?? 0)} />
        <Stack gap={4}>
          <Stack gap={2}>
            <Checkbox id="policy-enabled" name="enabled" label={t("telegramPage.policy.enabled")} helpText={t("telegramPage.policy.enabledHelp")} defaultChecked={data.policy.enabled} />
            <Text variant="body-sm" tone="subdued">
              {t("telegramPage.policy.reinstallHint")}
            </Text>
          </Stack>
          <Select
            label={t("telegramPage.policy.personalData")}
            name="personalData"
            defaultValue={data.policy.personalData}
            options={data.personalDataModes.map((m: PersonalDataMode) => ({ value: m, label: t(`telegramPage.policy.pd.${m}`) }))}
            error={errors.personalData ? t("error.validation") : null}
            helpText={
              <Stack gap={1}>
                <span>{t("telegramPage.policy.pdHelp.on_request")}</span>
                <span>{t("telegramPage.policy.pdHelp.off")}</span>
                <span>{t("telegramPage.policy.pdNotifications")}</span>
              </Stack>
            }
          />
          <Checkbox
            id="policy-allow-staff"
            name="allowStaff"
            label={t("telegramPage.policy.allowStaff")}
            helpText={t("telegramPage.policy.allowStaffHelp")}
            defaultChecked={data.policy.allowStaff}
          />
          <div>
            <Button type="submit" variant="primary" loading={busy}>
              {t("common.save")}
            </Button>
          </div>
        </Stack>
      </Form>
    </Card>
  );
}

type LinkRowView = LoaderData["links"][number];

function LinksCard({ data }: { data: LoaderData }) {
  const t = useT();
  const locale = useLocale();
  const busy = useNavigation().state !== "idle";
  const columns: Array<DataTableColumn<LinkRowView>> = [
    {
      key: "role",
      header: t("telegramPage.links.role"),
      primary: true,
      render: (r) => (
        <span>
          {t(`role.${r.role}`)}
          {r.me ? ` · ${t("telegramPage.links.you")}` : ""}
        </span>
      ),
    },
    { key: "label", header: t("telegramPage.links.label"), render: (r) => r.label ?? "—" },
    { key: "linked", header: t("telegramPage.links.linkedAt"), render: (r) => formatDateTime(r.linkedAt, locale) },
    { key: "seen", header: t("telegramPage.links.lastSeen"), render: (r) => formatDateTime(r.lastSeenAt, locale) },
    {
      key: "status",
      header: t("telegramPage.links.status"),
      render: (r) =>
        r.status !== "active" ? (
          <Badge tone="critical">{t("telegramPage.links.statusDisabled")}</Badge>
        ) : r.blocked ? (
          <Badge tone="warning">{t("telegramPage.links.statusBlocked")}</Badge>
        ) : (
          <Badge tone="success">{t("telegramPage.links.statusActive")}</Badge>
        ),
    },
    {
      key: "action",
      header: t("common.actions"),
      // Власний активний рядок — без «Вимкнути»: власник не відрізає себе (сервер теж відмовляє); свій Telegram від'єднує
      // «Відв'язати» в «Мій Telegram». Власний вимкнений рядок — «Увімкнути», щоб повернути доступ.
      render: (r) =>
        r.me && r.status === "active" ? (
          "—"
        ) : (
          <Form method="post">
            <input type="hidden" name="linkId" value={r.id} />
            {r.status === "active" ? (
              <ConfirmSubmitButton
                title={t("telegramPage.links.disableTitle")}
                message={t("telegramPage.links.disableConfirm")}
                confirmLabel={t("telegramPage.links.disable")}
                cancelLabel={t("common.cancel")}
                variant="critical"
                size="sm"
                name="intent"
                value="disableLink"
                loading={busy}
              >
                {t("telegramPage.links.disable")}
              </ConfirmSubmitButton>
            ) : (
              <Button type="submit" size="sm" name="intent" value="enableLink" loading={busy}>
                {t("telegramPage.links.enable")}
              </Button>
            )}
          </Form>
        ),
    },
  ];
  return (
    <Card title={t("telegramPage.links.title")} description={t("telegramPage.links.description")}>
      <Stack gap={3}>
        {/* A3: доступ до бота не залежить від Shopify — звільненого працівника вимикають тут або в «Працівники». */}
        <Banner tone="warning">{t("telegramPage.links.offboardingWarning")}</Banner>
        <DataTable
          columns={columns}
          rows={data.links}
          rowKey={(r) => r.id}
          caption={t("telegramPage.links.title")}
          emptyState={<Text tone="subdued">{t("telegramPage.links.empty")}</Text>}
        />
        {data.links.some((l) => l.status === "active" && l.blocked) ? (
          <Text variant="body-sm" tone="subdued">
            {t("telegramPage.links.blockedHint")}
          </Text>
        ) : null}
        <Text variant="body-sm" tone="subdued">
          {t("telegramPage.links.staffHint")}
        </Text>
      </Stack>
    </Card>
  );
}

function AboutCard({ data }: { data: LoaderData }) {
  const t = useT();
  const href = useHref();
  return (
    <Card title={t("telegramPage.about.title")}>
      <Stack gap={2}>
        <Text>{t("telegramPage.about.what")}</Text>
        <Text>{t("telegramPage.about.notConnected")}</Text>
        <Text>{t(`telegramPage.about.privacy.${data.policy.personalData}`)}</Text>
        {/* Як підключити бота (BotFather, Render) — лише власнику: працівник бота не підключає. */}
        {data.owner ? (
          <Disclosure summary={t("telegramPage.about.guideTitle")}>
            <Stack gap={1}>
              <Text variant="body-sm">{t("telegramPage.about.guide1")}</Text>
              <Text variant="body-sm">{t("telegramPage.about.guide2")}</Text>
              <Text variant="body-sm">{t("telegramPage.about.guide3")}</Text>
              <Text variant="body-sm">{t("telegramPage.about.guide4")}</Text>
              <Text variant="body-sm" tone="subdued">
                {t("telegramPage.about.guideFile")}
              </Text>
            </Stack>
          </Disclosure>
        ) : null}
        {data.role === "owner" ? (
          <div>
            <Button to={href("staff")} size="sm">
              {t("telegramPage.about.staffPage")}
            </Button>
          </div>
        ) : null}
      </Stack>
    </Card>
  );
}

export { RouteErrorBoundary as ErrorBoundary } from "~/components/route-error";
