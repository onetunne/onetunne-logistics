#!/usr/bin/env node
/**
 * Підписаний запит до /ops/check (modules/ops). Ключ — файл поза репозиторієм:
 *   OPS_KEY_FILE=<шлях до key.pem> OPS_URL=https://<сервер> node scripts/ops-check.mjs '{"check":"status"}'
 */
import { createHash, createPrivateKey, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";

const { OPS_KEY_FILE, OPS_URL, OPS_KEY_ID = "dev-2026-12" } = process.env;
const body = process.argv[2] ?? '{"check":"status"}';
if (!OPS_KEY_FILE || !OPS_URL) throw new Error("OPS_KEY_FILE and OPS_URL are required");
const url = new URL("/ops/check", OPS_URL);
const time = String(Date.now());
const nonce = randomBytes(18).toString("base64url");
const text = ["ot-ops-v1", "POST", url.host, url.pathname, time, nonce, createHash("sha256").update(body).digest("hex")].join("\n");
const signature = sign(null, Buffer.from(text), createPrivateKey(readFileSync(OPS_KEY_FILE))).toString("base64url");
const res = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", "x-ot-ops-key": OPS_KEY_ID, "x-ot-ops-time": time, "x-ot-ops-nonce": nonce, "x-ot-ops-signature": signature },
  body,
});
const answer = await res.text();
try {
  console.log(JSON.stringify(JSON.parse(answer), null, 1));
} catch {
  console.log(res.status, answer.slice(0, 300));
}
if (!res.ok) process.exitCode = 1;
