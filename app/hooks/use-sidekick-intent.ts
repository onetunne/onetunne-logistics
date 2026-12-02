/**
 * Етап 7 (S7-4): намір Sidekick на сторінці застосунку — docs/stage7-design.md §6.
 *
 * Читає `shopify.intents.request.value` (і підписується на зміни); null — сторінку відкрито не з наміру → нічого не
 * робить. Відповідь — лише одна: `complete({ operationId })` / `complete({ shipmentId })` → `response.ok(...)` (тільки
 * внутрішній uuid, без персональних даних), `close()` → `response.closed()`.
 *
 * ШЛЯХ СТОРІНКИ НЕ ЗМІНЮЄТЬСЯ: хук ніколи не переходить на іншу сторінку (зміна шляху тихо закриває намір, [ACT]) —
 * сторінки показують прогрес параметром запиту або станом компонента.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { getIntents, type IntentRequestLike } from "~/lib/app-bridge.client";
import { INTENTS, type IntentDefinition } from "~/modules/commands/catalog";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Відповідь наміру: рівно одне поле — id операції або відправлення (uuid). */
export type SidekickIntentResult = { operationId: string } | { shipmentId: string };

/** Перевірена відповідь (рівно одне відоме поле з uuid у нижньому регістрі) або null. */
export function intentResultPayload(result: unknown): { operationId: string } | { shipmentId: string } | null {
  if (typeof result !== "object" || result === null) return null;
  const entries = Object.entries(result as Record<string, unknown>);
  if (entries.length !== 1) return null;
  const [key, value] = entries[0]!;
  if ((key !== "operationId" && key !== "shipmentId") || typeof value !== "string" || !UUID_RE.test(value)) return null;
  return key === "operationId" ? { operationId: value.toLowerCase() } : { shipmentId: value.toLowerCase() };
}

/** Намір каталогу за типом і дією запиту (null — невідомий тип/дія). */
export function intentDefinitionFor(request: Pick<IntentRequestLike, "type" | "action"> | null): IntentDefinition | null {
  if (!request) return null;
  return INTENTS.find((i) => i.type === request.type && i.action === request.action) ?? null;
}

export type SidekickIntentPhase = "none" | "pending" | "answered" | "failed";

export interface SidekickIntent {
  /** Поточний запит наміру (null — сторінку відкрито не з наміру). */
  request: IntentRequestLike | null;
  /** Відповідний намір каталогу (INTENTS), якщо тип і дія відомі. */
  definition: IntentDefinition | null;
  /** none — наміру немає; pending — чекає відповіді; answered — відповідь надіслано; failed — не вдалося надіслати. */
  phase: SidekickIntentPhase;
  /** Успіх (людина підтвердила дію на сторінці): response.ok({ operationId } | { shipmentId }). Повертає, чи надіслано. */
  complete(result: SidekickIntentResult): Promise<boolean>;
  /** Людина закрила без змін: response.closed(). */
  close(): Promise<boolean>;
}

function toRequest(value: unknown): IntentRequestLike | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.type !== "string" || typeof v.action !== "string") return null;
  return { type: v.type, action: v.action, value: v.value, data: typeof v.data === "object" && v.data !== null ? (v.data as Record<string, unknown>) : undefined };
}

export function useSidekickIntent(): SidekickIntent {
  const [request, setRequest] = useState<IntentRequestLike | null>(null);
  const [phase, setPhase] = useState<SidekickIntentPhase>("none");
  // Відповідь надсилається лише раз (повторний клік / подвійний виклик — нічого).
  const answered = useRef(false);
  const requestRef = useRef<IntentRequestLike | null>(null);

  useEffect(() => {
    const intents = getIntents();
    if (!intents) return;
    const apply = (value: unknown) => {
      const next = toRequest(value);
      requestRef.current = next;
      setRequest(next);
      if (next && !answered.current) setPhase("pending");
      if (!next && !answered.current) setPhase("none");
    };
    apply(intents.request.value);
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = intents.request.subscribe(apply);
    } catch {
      unsubscribe = undefined;
    }
    return () => {
      if (typeof unsubscribe === "function") unsubscribe();
    };
  }, []);

  const respond = useCallback(async (send: (r: NonNullable<ReturnType<typeof getIntents>>["response"]) => Promise<void> | undefined) => {
    if (!requestRef.current || answered.current) return false;
    const response = getIntents()?.response;
    if (!response) return false;
    answered.current = true;
    try {
      await send(response);
      setPhase("answered");
      return true;
    } catch {
      setPhase("failed");
      return false;
    }
  }, []);

  const complete = useCallback(
    async (result: SidekickIntentResult) => {
      const payload = intentResultPayload(result);
      if (!payload) return false;
      return respond((r) => r?.ok(payload));
    },
    [respond],
  );

  const close = useCallback(() => respond((r) => r?.closed()), [respond]);

  return { request, definition: intentDefinitionFor(request), phase, complete, close };
}
