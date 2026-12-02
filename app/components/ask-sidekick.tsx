/**
 * Етап 7 (S7-4): кнопка «Запитати Sidekick» (Shopify Launch API) — docs/stage7-design.md §0 п. 1, §1, §3.
 *
 * Правила (перевіряють tests/stage7/client/*):
 * - показується ЛИШЕ у вбудованому застосунку (/app), якщо `window.shopify.sidekick` є і `await isEnabled()` повернув
 *   true (помилка → false); у демо (/demo) — ніколи (там немає App Bridge);
 * - питання ФІКСОВАНІ й локалізовані для кожного розділу (`sidekick.q.*`): лише питання, без адрес сторінок, без даних
 *   покупців, ≤ 5 500 символів; складаються ЛИШЕ з коду розділу й (необов'язково) перевіреного номера замовлення;
 * - надсилання — лише кліком людини (жодного виклику під час завантаження), рівно один `launch` на клік, без повторів:
 *   відмова Shopify (`sidekick.launch:`) показується, будь-яка інша помилка — «могло бути надіслано».
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useMatches } from "react-router";
import { useLocale, type Locale, type TranslateParams } from "~/i18n";
import sidekickMessages from "~/i18n/messages/sidekick";
import { isSidekickEnabled, launchSidekick, type LaunchOutcome } from "~/lib/app-bridge.client";
import { SIDEKICK_LIMITS } from "~/modules/commands/limits";
import { Button, Disclosure, Stack, Text } from "~/ui";
import { useShell } from "./shell";

// ---------------------------------------------------------------------------------------------------------------
// Переклади модуля sidekick (app/i18n/messages/sidekick.ts)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Переклад ключа модуля «sidekick» (мова → українська → сам ключ; параметри `{name}`). Модуль поки не зареєстровано в
 * MESSAGE_MODULES (app/i18n/index.ts — поза пакетом S7-4, REQUEST), тому сторінки етапу 7 читають його напряму.
 */
export function sidekickT(locale: Locale): (key: string, params?: TranslateParams) => string {
  return (key, params) => {
    const template = sidekickMessages[locale][key] ?? sidekickMessages.uk[key] ?? key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name: string) => {
      const v = params[name];
      return v === undefined || v === null ? match : String(v);
    });
  };
}

export function useSidekickT(): (key: string, params?: TranslateParams) => string {
  return sidekickT(useLocale());
}

// ---------------------------------------------------------------------------------------------------------------
// Розділи й питання (чисті функції)
// ---------------------------------------------------------------------------------------------------------------

/** Коди розділів, для яких є фіксовані питання (`sidekick.q.<код>.<n>`). */
export const SIDEKICK_SECTIONS = [
  "dashboard",
  "orders",
  "order",
  "problems",
  "waybills",
  "picking",
  "warehouse",
  "production",
  "finance",
  "bulk",
  "general",
] as const;
export type SidekickSection = (typeof SIDEKICK_SECTIONS)[number];

/** Питань на розділ (ключі `sidekick.q.<розділ>.1…N`). */
export const SIDEKICK_QUESTIONS_PER_SECTION = 2;

/**
 * Номер замовлення, який можна вставити в питання: «#1850», «1850», «OT-1850», «#1850-B». Не більше 8 цифр поспіль —
 * номер телефону, email, ім'я чи адреса (пробіли, «+», «@») не проходять (персональні дані не потрапляють у Sidekick).
 */
export const SIDEKICK_ORDER_NUMBER_RE = /^#?[A-Za-z]{0,8}-?\d{1,8}(?:-?[A-Za-z]{1,8})?$/;

/** Перевірений номер замовлення або null. */
export function safeOrderNumber(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return SIDEKICK_ORDER_NUMBER_RE.test(v) ? v : null;
}

const FIRST_SEGMENT_SECTION: Readonly<Record<string, SidekickSection>> = {
  orders: "orders",
  problems: "problems",
  waybills: "waybills",
  picking: "picking",
  warehouse: "warehouse",
  production: "production",
  finance: "finance",
  analytics: "finance",
  bulk: "bulk",
  operations: "bulk",
  sidekick: "waybills",
};

/**
 * Розділ для питань за шляхом сторінки (лише перший сегмент після /app). Фінансові питання — лише власнику
 * (працівник фінансових сторінок не бачить; на всяк випадок — загальні питання). Картка замовлення з відомим номером
 * — питання про це замовлення.
 */
export function sidekickSectionFor(pathname: string, opts: { role: "owner" | "staff"; orderNumber?: string | null }): SidekickSection {
  const rest = pathname.replace(/^\/(?:app|demo)(?=\/|$)/, "").replace(/^\/+/, "");
  const first = rest.split("/")[0] ?? "";
  if (first === "") return "dashboard";
  const hasOrder = Boolean(safeOrderNumber(opts.orderNumber));
  if ((first === "orders" || first === "sidekick") && hasOrder && rest.split("/").length > 1) return "order";
  const section = FIRST_SEGMENT_SECTION[first] ?? "general";
  if (section === "finance" && opts.role !== "owner") return "general";
  return section;
}

export interface SidekickQuestion {
  /** Ключ повідомлення (`sidekick.q.<розділ>.<n>`). */
  key: string;
  text: string;
}

/**
 * Питання розділу мовою інтерфейсу. Складається ЛИШЕ з фіксованого шаблону й (для «order») перевіреного номера
 * замовлення; недійсний номер → питання розділу «orders». Кожне питання ≤ SIDEKICK_LIMITS.launchMessageMaxChars.
 */
export function sidekickQuestions(locale: Locale, section: SidekickSection, orderNumber?: string | null): SidekickQuestion[] {
  const number = safeOrderNumber(orderNumber);
  const effective: SidekickSection = section === "order" && !number ? "orders" : section;
  const tr = sidekickT(locale);
  const out: SidekickQuestion[] = [];
  for (let n = 1; n <= SIDEKICK_QUESTIONS_PER_SECTION; n += 1) {
    const key = `sidekick.q.${effective}.${n}`;
    const text = (effective === "order" ? tr(key, { number }) : tr(key)).trim();
    if (text && text !== key && text.length <= SIDEKICK_LIMITS.launchMessageMaxChars) out.push({ key, text });
  }
  return out;
}

/** Одне питання (для перевірок): те саме, що бачить людина в кнопці. */
export function buildSidekickPrompt(locale: Locale, section: SidekickSection, index: number, orderNumber?: string | null): string | null {
  return sidekickQuestions(locale, section, orderNumber)[index]?.text ?? null;
}

/** Маршрути, з даних яких береться номер замовлення (лише поле order.orderNumber; перевіряється safeOrderNumber). */
const ORDER_ROUTE_IDS = ["app-order", "app-sidekick-shipment"] as const;

function orderNumberFromMatches(matches: ReadonlyArray<{ id: string; data?: unknown; loaderData?: unknown }>): string | null {
  for (const m of matches) {
    if (!(ORDER_ROUTE_IDS as readonly string[]).includes(m.id)) continue;
    const data = (m.loaderData ?? m.data) as { order?: { orderNumber?: unknown } } | null | undefined;
    const number = safeOrderNumber(data?.order?.orderNumber);
    if (number) return number;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Компонент
// ---------------------------------------------------------------------------------------------------------------

export type AskStatus = { status: "idle" } | { status: "sending" } | LaunchOutcome;

export interface AskSidekickPanelProps {
  questions: readonly SidekickQuestion[];
  status: AskStatus;
  onAsk: (question: SidekickQuestion) => void;
  /** Переклад модуля sidekick (sidekickT). */
  sk: (key: string, params?: TranslateParams) => string;
}

function statusLine(status: AskStatus, sk: AskSidekickPanelProps["sk"]): { text: string; tone: "subdued" | "success" | "critical" | "warning" } | null {
  switch (status.status) {
    case "sending":
      return { text: sk("sidekick.ask.sending"), tone: "subdued" };
    case "sent":
      return { text: sk("sidekick.ask.sent"), tone: "success" };
    case "refused":
      return { text: status.reason ? sk("sidekick.ask.refused", { reason: status.reason }) : sk("sidekick.ask.refusedNoReason"), tone: "critical" };
    case "uncertain":
      return { text: sk("sidekick.ask.uncertain"), tone: "warning" };
    case "unavailable":
      return { text: sk("sidekick.ask.unavailable"), tone: "critical" };
    default:
      return null;
  }
}

/** Вигляд (без App Bridge): розкривний список фіксованих питань і рядок стану. Підходить для 320 px (кнопки переносять текст). */
export function AskSidekickPanel({ questions, status, onAsk, sk }: AskSidekickPanelProps) {
  const line = statusLine(status, sk);
  const busy = status.status === "sending";
  return (
    <div className="ot-sidekick-ask" data-sidekick-ask="">
      <Disclosure summary={sk("sidekick.ask.button")}>
        <Stack gap={2}>
          <Text variant="body-sm" tone="subdued">
            {sk("sidekick.ask.help")}
          </Text>
          <div role="group" aria-label={sk("sidekick.ask.questions")}>
          <Stack as="ul" gap={2}>
            {questions.map((q) => (
              <li key={q.key}>
                <Button
                  size="sm"
                  fullWidth
                  data-sidekick-question={q.key}
                  disabled={busy}
                  // Довге питання переноситься (кнопки набору — в один рядок) — без горизонтальної прокрутки на 320 px.
                  style={{ whiteSpace: "normal", height: "auto", textAlign: "start", justifyContent: "flex-start" }}
                  onClick={() => onAsk(q)}
                >
                  {q.text}
                </Button>
              </li>
            ))}
          </Stack>
          </div>
          <div role="status" aria-live="polite">
            {line ? (
              <Text variant="body-sm" tone={line.tone}>
                {line.text}
              </Text>
            ) : null}
          </div>
        </Stack>
      </Disclosure>
    </div>
  );
}

/**
 * Кнопка в оболонці застосунку (components/layout.tsx). На сервері й до перевірки `isEnabled()` нічого не рендерить
 * (той самий HTML під час гідратації); у демо — ніколи.
 */
export function AskSidekick() {
  const shell = useShell();
  const locale = useLocale();
  const location = useLocation();
  const matches = useMatches();
  const embedded = shell.mode === "production" && shell.basePath === "/app";
  const [enabled, setEnabled] = useState(false);
  const [status, setStatus] = useState<AskStatus>({ status: "idle" });
  const sending = useRef(false);

  useEffect(() => {
    if (!embedded) return;
    let cancelled = false;
    void isSidekickEnabled().then((ok) => {
      if (!cancelled) setEnabled(ok);
    });
    return () => {
      cancelled = true;
    };
  }, [embedded]);

  // Новий розділ — без старого стану надсилання.
  useEffect(() => {
    setStatus({ status: "idle" });
  }, [location.pathname]);

  const onAsk = useCallback((question: SidekickQuestion) => {
    // Один виклик на клік; поки триває — інші кліки ігноруються (жодних повторів).
    if (sending.current) return;
    sending.current = true;
    setStatus({ status: "sending" });
    void launchSidekick(question.text).then(
      (outcome) => {
        sending.current = false;
        setStatus(outcome);
      },
      () => {
        sending.current = false;
        setStatus({ status: "uncertain" });
      },
    );
  }, []);

  if (!embedded || !enabled) return null;
  const orderNumber = orderNumberFromMatches(matches);
  const section = sidekickSectionFor(location.pathname, { role: shell.actor.role, orderNumber });
  return <AskSidekickPanel questions={sidekickQuestions(locale, section, orderNumber)} status={status} onAsk={onAsk} sk={sidekickT(locale)} />;
}
