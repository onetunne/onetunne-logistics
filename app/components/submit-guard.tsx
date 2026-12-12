/**
 * Захист від випадкового подвійного надсилання форм (подвійний клік, повторне натискання «Підтвердити»).
 *
 * Слухач `submit` на рівні документа (фаза перехоплення — раніше за обробник React Router): форма з method="post",
 * яка вже надсилається, отримує `data-ot-submitting`, а повторне надсилання тієї самої форми скасовується, доки
 * навігація й усі fetcher-и не завершаться (або не мине SUBMIT_GUARD_MAX_MS — на випадок відповіді без навігації).
 * Сервер однаково захищений (ідемпотентні сервіси, CAS, версії налаштувань) — це лише захист інтерфейсу.
 *
 * Виняток: форми з атрибутом `data-ot-allow-repeat` (сканування в пакуванні, симулятор чату) — там повтор очікуваний.
 */
import { useEffect } from "react";
import { useFetchers, useNavigation } from "react-router";

export const SUBMIT_GUARD_ATTR = "data-ot-submitting";
export const SUBMIT_GUARD_ALLOW_ATTR = "data-ot-allow-repeat";
export const SUBMIT_GUARD_MAX_MS = 20_000;

/** Чи треба скасувати це надсилання (чиста функція для тестів). Позначає форму, якщо пропускає. */
export function guardSubmit(form: HTMLFormElement, now: number): "allow" | "block" {
  const method = (form.getAttribute("method") ?? "get").toLowerCase();
  if (method !== "post" || form.hasAttribute(SUBMIT_GUARD_ALLOW_ATTR)) return "allow";
  const since = Number(form.getAttribute(SUBMIT_GUARD_ATTR));
  if (Number.isFinite(since) && since > 0 && now - since < SUBMIT_GUARD_MAX_MS) return "block";
  form.setAttribute(SUBMIT_GUARD_ATTR, String(now));
  return "allow";
}

export function clearSubmitGuards(root: ParentNode): void {
  root.querySelectorAll(`form[${SUBMIT_GUARD_ATTR}]`).forEach((f) => f.removeAttribute(SUBMIT_GUARD_ATTR));
}

export function SubmitGuard() {
  const navigation = useNavigation();
  const fetchers = useFetchers();
  const busy = navigation.state !== "idle" || fetchers.some((f) => f.state !== "idle");

  useEffect(() => {
    const onSubmit = (event: SubmitEvent) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      if (guardSubmit(form, Date.now()) === "block") {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    document.addEventListener("submit", onSubmit, true);
    return () => document.removeEventListener("submit", onSubmit, true);
  }, []);

  useEffect(() => {
    if (!busy) clearSubmitGuards(document);
  }, [busy]);

  return null;
}
