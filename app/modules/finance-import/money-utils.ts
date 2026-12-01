/** Етап 6, WP5: дрібні BigInt-помічники грошей імпорту (мінорні одиниці, без float). */
import { fromMinor, toMinor } from "~/lib/money";

export const abs = (v: bigint): bigint => (v < 0n ? -v : v);

/** Σ десяткових рядків (мінорні одиниці). */
export function sumMinor(values: readonly string[]): bigint {
  return values.reduce((a, v) => a + toMinor(v), 0n);
}

/** Σ за валютами → { валюта: "десятковий рядок" } (ключі за абеткою). */
export function totalsByCurrency(items: ReadonlyArray<{ amount: string; currency: string }>): Record<string, string> {
  const map = new Map<string, bigint>();
  for (const i of items) map.set(i.currency, (map.get(i.currency) ?? 0n) + toMinor(i.amount));
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([c, v]) => [c, fromMinor(v)]));
}

export const negate = (amount: string): string => fromMinor(-toMinor(amount));
