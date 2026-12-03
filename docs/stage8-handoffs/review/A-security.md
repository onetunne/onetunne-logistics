<!-- Етап 8, фінальний незалежний огляд — рецензент A (безпека й права доступу), 2026-12-02 -->

## Security and access-control review of stage 8 (Telegram bot)

**Summary:** two important issues, no critical ones, four minor ones. The core is solid: permission checks, finance
isolation, confirmations, escaping and secret handling all held up under test. Every claim below was confirmed by a
temporary test (PGlite unless noted, no network); `tests/stage8/_review_security/` was deleted; no other file changed.

### Findings

**A1 — important (conditional; one step unverified). Anyone using the demo can redirect the demo bot's webhook, and with it the webhook secret.**
- Where: `app/pages/telegram.tsx` — in demo, `publicUrlFor` uses `new URL(request.url).origin` (connect / disconnect intents); `app/server/context.server.ts` — with no `DEMO_PASSWORD` every visitor is let in, default demo role `owner`; `app/modules/telegram/setup.server.ts` — `setWebhook(url, secret_token = webhookSecretFor(token))`; `@react-router/express` + `server.mjs` + `render.yaml` (`TRUST_PROXY=1`): `request.url` takes host and protocol from `X-Forwarded-Host` / `X-Forwarded-Proto`.
- Scenario: the demo service has `TELEGRAM_BOT_TOKEN` and no `DEMO_PASSWORD`; an anonymous visitor posts `intent=connect` to `/demo/telegram` with `X-Forwarded-Host: attacker.example`, `X-Forwarded-Proto: https` (works only if Render's edge passes that header through — not verified). Telegram then sends every update plus the secret header to the attacker. Even without spoofing, any visitor can disconnect or repeatedly connect the bot. If the production token is reused on the demo, the same attack reaches production. The docs only say a separate demo bot is "better".
- Evidence (passed): with Express `trust proxy`=1 the forged headers gave `req.protocol === "https"`, `req.hostname === "attacker.example"`; a `connect` as the demo owner made the fake Bot API receive `setWebhook {url: "https://attacker.example/telegram/webhook", secret_token: webhookSecretFor(TOKEN)}`; `disconnect` called `deleteWebhook`.
- Fix: in demo take the public URL from configuration (`RENDER_EXTERNAL_URL`), never from the request; refuse / hide connect, disconnect, check when demo mode has a bot token but no `DEMO_PASSWORD`; make a separate demo bot a MUST in the docs.

**A3 — important. Bot access survives revocation on the Shopify side.**
- Where: `app/server/context.server.ts` `resolveShopifyActorReadOnly` reads only `staff_members` (a missing row → active default staff); `messenger/core.server.ts`; `app/routes/webhooks.app.uninstalled.tsx` — uninstall only deletes sessions and records the uninstall; links and the bot are untouched.
- Scenario: an employee leaves and is removed in Shopify Admin (normal offboarding); they can no longer open the app, but their Telegram chat keeps full staff rights (order cards, delivery data on request, documents, waybill creation). The same after the owner uninstalls the app. The docs explain how to deactivate a worker but never warn that removing them in Shopify is not enough.
- Evidence: production mode, linked staff, `recordUninstall` + cleared `shopify_sessions` → `o:dlv` still returned the full fictional card.
- Fix: on `app/uninstalled` disable all `messenger_links` or set `telegram.enabled=false`; offboarding warning in the docs and on the page; show `staff_members.last_seen_at`; optionally suspend staff links after N days without opening the app.

**A4 — minor. Heavy background document and export requests are never de-duplicated or capped** (`confirm.server.ts` `startDeferredAction` creates a new executing row and job on every tap — `w:dl`, `w:inv`, `w:lbl`, finance export; up to 5 parts / 40 MB per run; single sequential job worker). 5 taps on `w:lbl` → 5 executing confirmations and 5 jobs. Fix: reuse an executing row with the same link, action and payload hash, or cap concurrent background actions per link.

**A5 — minor (very narrow race). Disabling a link can race with redeeming a code** (`links.server.ts` checks `hasDisabledLink` without a lock; the previous link is locked later). PostgreSQL test with a widened window: `redeem={"ok":true} links=["disabled","active"]`. Fix: lock all the user's link rows before checking, or a per-actor advisory lock in `disableLink` and redeem.

**A6 — minor. Strangers get a reply to every message** (`unlinkedFlow` answers every update from an unlinked chat; a journal row per update for 180 days; only 30 updates/min/chat). Fix: reply to unlinked chats once per hour (as `disabledFlow`), except `/start` and `/help`.

**A2 — minor. Without a token, GET on the webhook route returns 405 instead of 404** (`routes/telegram-webhook.tsx` loader does not check the token; POST correctly 404). Fix: check the token in the loader too.

### Checked and OK
- Webhook: 404 on POST without a token; then 405 → 413 / 400 → 401 with the secret before the body; `timingSafeEqual` (also for different lengths); 64 KB limit on Content-Length and the streamed body; secret = HMAC-SHA256(token, label), base64url; errors log codes only; a 401 writes nothing.
- Linking: 16 random bytes, SHA-256 only, 10 minutes, one valid code per user; redeem locks the code row, `used_at` CAS; ≤ 5 failures/hour/chat; a chat linked to someone else is refused; owner only with the owner's own code; current rights re-resolved on every update, confirmation and notification; deactivated staff → empty permissions; `allowStaff` applies to existing links; demo actors only in demo, `shopify:*` only in production.
- Permissions: screen access first, `Object.hasOwn` verbs, handlers call `requirePermission`; `createConfirmation` / `startDeferredAction` check `actionAccess`; services re-check. Sweep: a default staff member made 3762 forged presses across all verbs — 0 confirmations for actions they lack, no money output, every finance verb «лише власнику».
- Finance: `ownerOnly` + `requireFinance` everywhere incl. export; batch cost via `canFinance`; refund / daily report / system error notifications owner-only at queue and send; daily report built with the owner as actor; text commands use the same dispatch.
- Confirmations: bound to chat link and actor, TTL, pending → executing CAS on version; async actions queued in the same transaction; the job re-checks link, policy, actor, permissions and payload hash; text commands never produce a confirmation route; PostgreSQL concurrency tests 4/4.
- Policy: private chats only; 30 updates/min; `enabled=false` silences the bot, blocks linking, queued jobs refuse.
- Pages: React Router 7.18.7 checks Origin on document and single-fetch actions; connect / disconnect / check / policy — owner + `settings.manage`; disable / enable — owner + `staff.manage`; unlink and preferences bound to the user's own actor; staff page data has no webhook URL, other links or policy version; simulator demo-only (three guards), download only from the current chat, bot HTML → React nodes, https-only links.
- Escaping: HTML injected into shipping name / address / company, line-item, product, variant and batch titles came out escaped; only `b`, `i`, `code` tags in output; SQL parameterised; interpreter arguments validated.
- Secrets: token read only in `setup.server.ts`; the client masks `bot<token>`, no URL / stack in errors, refuses redirects; database, audit, journal, `jobs.last_error`, page data hold no token; the logger redacts keys containing "token".
- Existing tests: 12 files / 162 tests pass on PGlite (core, telegram, pages, finance).
