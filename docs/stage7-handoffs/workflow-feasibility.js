export const meta = {
  name: 'stage7-sidekick-feasibility',
  description: 'Stage 7: research official Shopify Sidekick app extensions (actions, data, Tools API, Launch API) and confirm feasibility for our custom embedded app; map our internal functions; synthesize and adversarially verify',
  phases: [
    { title: 'Research', detail: 'official docs by topic + our codebase map' },
    { title: 'Synthesize', detail: 'feasibility verdict, limits, architecture, tool allocation' },
    { title: 'Verify', detail: 'skeptics re-check each feasibility-critical claim against the docs' },
  ],
}

const RULES = `
Rules: Read OFFICIAL sources only (shopify.dev; Shopify changelog shopify.dev/changelog; help.shopify.com; github.com/Shopify official repos/packages;
npm registry pages of official @shopify packages). shopify.dev pages have Markdown versions: append ".md" to the path
(e.g. https://shopify.dev/docs/apps/build/sidekick.md); https://shopify.dev/llms.txt may list pages. Use WebFetch (or curl through the proxy) — do NOT use
any mcp__Shopify__* tool (they act on stores). Do not send any personal data or project secrets anywhere. Never guess: every fact must carry the URL and a
short verbatim quote. If a page is missing/404/blocked, say so explicitly (that itself is evidence) and try neighbouring pages (parent section, "reference",
"changelog"). Record the page's API version / "developer preview" / "beta" / plan / distribution / region / language / surface (web admin, mobile app) notes
exactly. Today is 2026-12-02; our app: Shopify embedded app, React Router 7 template (@shopify/shopify-app-react-router ^4.0.4, @shopify/app-bridge-react
^4.3.1), Admin GraphQL API 2026-10, distribution: Custom Distribution (single merchant store via Dev Dashboard), not App Store; shopify.app.toml in the repo
root (/home/user/onetunne-logistics). Working dir is read-only for you: do not modify repo files.`

const FACT_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    pagesRead: { type: 'array', items: { type: 'object', properties: { url: { type: 'string' }, status: { type: 'string' } }, required: ['url', 'status'] } },
    facts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          claim: { type: 'string' },
          quote: { type: 'string' },
          url: { type: 'string' },
          importance: { type: 'string', enum: ['blocking', 'design', 'detail'] },
        },
        required: ['claim', 'quote', 'url', 'importance'],
      },
    },
    eligibility: { type: 'string', description: 'What exactly is required to use this (plan, distribution type, preview opt-in, store type, API version, CLI version, surfaces, languages). Say UNKNOWN where docs are silent.' },
    limits: { type: 'string', description: 'Numeric limits (number of tools/actions/intents, payload sizes, timeouts, rate limits) with quotes' },
    openQuestions: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
  },
  required: ['topic', 'pagesRead', 'facts', 'eligibility', 'limits', 'openQuestions', 'summary'],
}

const TOPICS = [
  { key: 'overview', prompt: `TOPIC: Sidekick for apps — overview and eligibility. Start at https://shopify.dev/docs/apps/build/sidekick(.md) and every page it links
(concepts, requirements, getting started, best practices, limitations, FAQ). Determine precisely: what "Sidekick app extensions" are; which app types are
eligible (public App Store apps only? custom-distribution apps? apps on dev stores?); is it GA, developer preview or beta (opt-in needed? which stores);
plan requirements of the merchant store; languages (does Sidekick accept Ukrainian prompts? official language list); surfaces (web admin, Shopify mobile
app, POS); review/approval requirements; whether app content is used for training; data/privacy rules; how many apps/tools can be active; any statement on
merchant staff permissions / user roles being respected. Also check help.shopify.com Sidekick pages for languages, plans and regions.` },
  { key: 'actions', prompt: `TOPIC: Sidekick App Actions. Read https://shopify.dev/docs/apps/build/sidekick/build-app-actions(.md) and every linked reference page
(extension targets, TOML configuration, intents/"actions" schema, UI extension surfaces, how Sidekick decides to call an action, how the app UI is opened,
confirmation UX, parameters/inputs schema, return values). Determine: what an "app action" actually executes (opens an app page / modal / admin action
extension? runs code server-side? can it mutate data?); whether the merchant must confirm in UI; how many actions/intents are allowed per app (exact
numbers); naming/description length limits; localization of descriptions; required CLI / API versions; deploy process (shopify app deploy, extension
versions); whether it works for custom-distribution apps.` },
  { key: 'data', prompt: `TOPIC: Sidekick App Data. Read https://shopify.dev/docs/apps/build/sidekick/build-app-data(.md) and every linked reference page.
Determine: how Sidekick reads app data (App Bridge Tools registered from the embedded app page? a backend endpoint? Admin API metaobjects/metafields? an
"app data" extension with GraphQL?); authentication (session token, app proxy?); whether data tools run only while the app is open in the admin or always;
schema format of tools (JSON schema? names/descriptions limits); maximum number of tools; response size limits; latency/timeouts; whether results are
shown to the merchant verbatim; whether tools can perform writes; privacy/PII guidance; examples.` },
  { key: 'appbridge', prompt: `TOPIC: App Bridge "Tools API" and Sidekick "Launch API" (opening Sidekick from inside an app with a prompt). Search shopify.dev
App Bridge reference (https://shopify.dev/docs/api/app-bridge-library and its APIs list, e.g. .../apis/tools, .../apis/sidekick, .../apis/intents, and
anything named "tools", "sidekick", "launch", "ai") and the @shopify/app-bridge-types / @shopify/app-bridge-react npm package versions & changelogs.
Determine: exact API names and signatures (e.g. shopify.tools.register(...)? shopify.sidekick.open(...)?), required App Bridge version (CDN app-bridge.js
is always latest?), whether our template (React Router, App Bridge from cdn.shopify.com via AppProvider) supports it, mobile support, whether tools only
work while the app iframe is loaded, how tool calls are authenticated against our backend, examples. Also check "Admin intents" / "app intents" if they are
how actions are exposed.` },
  { key: 'platform', prompt: `TOPIC: Platform compatibility and alternatives. (1) Shopify CLI and app configuration: which extension type(s) / TOML entries are needed
for Sidekick (actions/data), minimum CLI version, whether "shopify app deploy" releases them, whether custom-distribution (Dev Dashboard, single store)
apps can ship them, whether a development store / dev preview is required. Check shopify.dev/changelog for Sidekick-for-apps announcements (dates, status:
preview/GA, restrictions). (2) External use: is there ANY official API to call Sidekick from outside Shopify admin (Telegram/WhatsApp bots, webhooks,
REST/GraphQL "sidekick" endpoints)? Look for official statements; check Shopify Inbox/Shopify Messaging/"Shopify Magic" APIs and official MCP servers
(Storefront MCP / Customer Accounts MCP / Dev MCP / "Shopify Catalog") to identify the nearest officially supported way for a future Telegram/WhatsApp
assistant WITHOUT Sidekick. (3) Admin UI extensions (admin action / admin block / admin print action targets on orders) as the nearest official fallback
for one-click actions inside order pages and bulk selection (e.g. "admin.order-index.selection-action.render"), including limits and custom-app support.
(4) Whether Sidekick respects staff permissions / which user context the app receives.` },
]

const CODE_PROMPT = `${RULES}
TOPIC: OUR CODEBASE MAP for Sidekick (read-only; repo /home/user/onetunne-logistics, branch claude/stage-7-sidekick = end of stage 6). Read CLAUDE.md first
(already in your context), then map the internal functions a Sidekick integration must reuse (no duplicated logic):
- waybills: create (single, bulk), reissue, cancel, print/merge documents & invoices, list orders without waybills, tracking/status refresh — find the
  service functions, their permission checks (requirePermission/can), idempotency keys, background jobs (jobs table, job types), existing bulk flows;
- orders: search/list filters, validation (validateOrder), suggestions (acceptSuggestion), address edits with history, bulk safe auto-fixes, Shopify re-sync,
  problems/delayed lists;
- warehouse/production/packaging: modules/warehouse/commands.server.ts (WAREHOUSE_COMMAND_NAMES, preview → confirmed, withOperationLock), balances,
  reservations, batches, materials;
- finance: modules/finance-reports commands / FINANCE_TOOLS / AI dataset (docs/finance-readiness.md), requireFinance, profitLabelFor, order profit card;
- assistant layer: modules/assistant/tools.server.ts (permissions, confirmations, modes, audit), modules/privacy/redact.ts, integrations/llm, knowledge base
  (integrations/knowledge), customer-requests; docs/ai-whatsapp-readiness.md, docs/telegram-warehouse-readiness.md;
- auth/session: how /app/* authenticates (authenticate.admin), how the actor/role is derived (sessionToken.sub + OWNER_SHOPIFY_USER_IDS), how App Bridge is
  loaded (AppProvider, cdn), API routes / resource routes with Origin checks; audit_log.
Return, in the schema: facts = one entry per reusable function / registry (claim = what it does + exact export name + file path + permission + whether it
supports preview/confirm/bulk/idempotency; quote = the key code line; url = file path:line). eligibility = how an external caller (App Bridge tool running
in the embedded iframe, or a backend endpoint) could invoke these with the merchant's identity and permission checks today. limits = gaps (what is missing
for: bulk waybill creation with one confirmation + progress; order search by free-text criteria; finance Q&A tools).`

const SYNTH_PROMPT = (all) => `${RULES}
You are the lead architect. Below are research results (JSON). Produce a precise, honest FEASIBILITY REPORT for the owner's stage 7 concept
(Shopify Sidekick as the main AI; App Actions, App Data, Tools API; Ukrainian/English commands; waybills incl. bulk with one confirmation + background queue +
progress; orders; warehouse/production; finance owner-only with numbers only from our finance module; "Ask Sidekick" button via Launch API; security: server-
side permission checks, confirmations, command journal, minimal PII; limits of tools/intents; future Telegram/WhatsApp — Sidekick is NOT an external API;
knowledge base). Work only from the evidence; where evidence is missing say UNKNOWN and what would confirm it (e.g. a test on the owner's dev store).

Return Markdown (English, for the lead) with sections:
1. Verdict per capability (table: capability | officially supported? (yes / yes-with-limits / preview-only / no / unknown) | evidence URL | consequence for us).
   Cover at least: app data tools; app actions; Tools API; Launch API; custom-distribution eligibility; required plan / preview opt-in; Ukrainian language;
   mobile; writes/mutations from Sidekick; confirmations; staff permissions; external API for Telegram/WhatsApp.
2. Hard limits (numbers with quotes) and how to allocate our functions within them (logistics / orders / warehouse / production / finance) — concrete list of
   proposed tool names & action names with one-line purpose, staying within limits; group bulk operations behind preview → one confirmation → job.
3. Architecture: where code lives (extension dirs, App Bridge registration in the embedded app, backend resource routes with authenticate.admin + Origin, a
   shared "command" layer reusing modules/assistant/tools.server.ts and existing services for future Telegram), journal, PII minimisation, finance gating.
4. What cannot be done / blockers and the nearest officially supported alternative for each.
5. Proposed implementation plan as work packages with disjoint file ownership (≤ 6 packages), each with tests to write (Vitest with mocked App Bridge /
   session; no real store), and what must be verified by the owner on a dev store (with step list).
6. Open questions that only the owner can decide.
Keep claims tied to evidence. RESEARCH JSON:
${all}`

const VERIFY_PROMPT = (claim) => `${RULES}
You are a skeptic. Re-check this feasibility-critical claim against the OFFICIAL docs yourself (fetch the pages; do not trust the claim's quote). Default to
"refuted" if you cannot find direct evidence. Claim:
${claim}`

const VERDICT = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['confirmed', 'refuted', 'partly', 'unverifiable'] },
    correctedClaim: { type: 'string' },
    evidence: { type: 'array', items: { type: 'object', properties: { url: { type: 'string' }, quote: { type: 'string' } }, required: ['url', 'quote'] } },
  },
  required: ['verdict', 'correctedClaim', 'evidence'],
}

const CLAIMS_SCHEMA = {
  type: 'object',
  properties: { claims: { type: 'array', items: { type: 'string' } } },
  required: ['claims'],
}

phase('Research')
const research = await parallel([
  ...TOPICS.map(t => () => agent(`${RULES}\n${t.prompt}`, { label: `docs:${t.key}`, phase: 'Research', schema: FACT_SCHEMA })),
  () => agent(CODE_PROMPT, { label: 'code:map', phase: 'Research', schema: FACT_SCHEMA }),
])
const ok = research.filter(Boolean)
log(`research results: ${ok.length}/${TOPICS.length + 1}`)
const all = JSON.stringify(ok)

phase('Synthesize')
const report = await agent(SYNTH_PROMPT(all), { label: 'synthesis', phase: 'Synthesize' })
const claims = await agent(`From this feasibility report, extract the 8–12 claims that most determine what we can build (eligibility of custom-distribution
apps, preview/plan requirements, whether actions/data can mutate data, confirmation mechanism, tool/action count limits, language support, mobile support,
Launch API existence/signature, Tools API existence/signature, external API availability). One self-contained sentence each, including the cited URL.
REPORT:\n${report}`, { label: 'extract-claims', phase: 'Verify', schema: CLAIMS_SCHEMA })

phase('Verify')
const verdicts = await parallel((claims?.claims || []).map((c, i) => () =>
  agent(VERIFY_PROMPT(c), { label: `verify:${i + 1}`, phase: 'Verify', schema: VERDICT }).then(v => ({ claim: c, ...(v || { verdict: 'unverifiable', correctedClaim: '', evidence: [] }) }))))
return { report, verdicts: verdicts.filter(Boolean), research: ok }
