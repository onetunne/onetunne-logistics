/**
 * Доступ до /ops/check: підписаний запит (Ed25519), а не пароль чи посилання. Вхід Shopify (/app/*) це не змінює й не обходить:
 * окремий маршрут, окремий актор з обмеженими правами, база лише для читання.
 *
 * Підпис охоплює метод, хост, шлях, час, одноразовий номер і SHA-256 тіла: перехоплений запит не можна ні змінити, ні
 * повторити, ні надіслати іншому серверу. Будь-яка невідповідність → null (маршрут відповідає 404, як на неіснуючу адресу).
 */
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import type { Actor, Permission } from "~/domain/permissions";
import { OPS_KEYS, type OpsKey } from "./keys";

/** Запит діє стільки мс від часу підпису (в обидва боки — на розбіжність годинників). */
export const OPS_SIGNATURE_WINDOW_MS = 60_000;
export const OPS_BODY_MAX_BYTES = 4 * 1024;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** Лише читання: жодного права змінювати замовлення, накладні, налаштування чи склад. waybills.create — для перевірки ПЕРЕД створенням. */
export const OPS_PERMISSIONS: readonly Permission[] = ["orders.view", "waybills.create", "problems.view", "settings.view", "finance.view", "warehouse.view"];

export const OPS_ACTOR: Actor = {
  kind: "user",
  id: "ops:diagnostics",
  displayName: "Server check",
  role: "owner",
  permissions: new Set(OPS_PERMISSIONS),
};

export interface OpsRequest {
  method: string;
  host: string;
  path: string;
  body: string;
  headers: { key: string | null; time: string | null; nonce: string | null; signature: string | null };
}

/** Рядок, який підписує клієнт (scripts/ops-check.mjs будує такий самий). */
export function opsSigningString(r: Pick<OpsRequest, "method" | "host" | "path" | "body">, time: string, nonce: string): string {
  return ["ot-ops-v1", r.method, r.host, r.path, time, nonce, createHash("sha256").update(r.body).digest("hex")].join("\n");
}

function publicKeyOf(key: OpsKey): KeyObject {
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.publicKey }, format: "jwk" });
}

export class OpsNonces {
  private readonly seen = new Map<string, number>();
  /** true — номер новий (і тепер використаний). */
  use(nonce: string, now: number): boolean {
    for (const [n, until] of this.seen) if (until <= now) this.seen.delete(n);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, now + 2 * OPS_SIGNATURE_WINDOW_MS);
    return true;
  }
}

/** id ключа, яким підписано запит, або null. */
export function verifyOpsRequest(r: OpsRequest, opts: { now: number; nonces: OpsNonces; keys?: readonly OpsKey[] }): string | null {
  const { key: id, time, nonce, signature } = r.headers;
  if (!id || !time || !nonce || !signature || !/^\d{13}$/.test(time) || !NONCE_RE.test(nonce) || signature.length > 100) return null;
  if (Math.abs(opts.now - Number(time)) > OPS_SIGNATURE_WINDOW_MS) return null;
  const key = (opts.keys ?? OPS_KEYS).find((k) => k.id === id);
  if (!key || opts.now >= Date.parse(key.expiresAt)) return null;
  try {
    if (!verify(null, Buffer.from(opsSigningString(r, time, nonce)), publicKeyOf(key), Buffer.from(signature, "base64url"))) return null;
  } catch {
    return null;
  }
  return opts.nonces.use(nonce, opts.now) ? id : null;
}
