# Stage 7 (Shopify Sidekick as main AI): feasibility report for ONE TUNNE Logistics

Date: 2026-12-02. Scope: owner's stage 7 concept. Sources: the five research JSON blocks, plus a read-only check of the repo on branch `claude/stage-7-sidekick`. No repo files were changed and nothing was deployed or tested on a store.

**Overall verdict.** Feasible as a read-mostly assistant inside Shopify admin (web). Writes happen only on our own pages after a human click. It is not feasible as Sidekick committing changes from chat, as an external API for Telegram/WhatsApp, or with guaranteed Ukrainian support. Four go/no-go items are **UNKNOWN** and can only be settled by a test on the owner's dev store or by reading help.shopify.com, which was blocked in the research session:
- custom-distribution eligibility;
- store plan, region and language availability;
- mobile support for extensions;
- whether Sidekick filters tools by staff permissions.

Evidence key (all read with HTTP 200 unless noted):
- [SK] https://shopify.dev/docs/apps/build/sidekick.md
- [DATA] https://shopify.dev/docs/apps/build/sidekick/build-app-data.md
- [ACT] https://shopify.dev/docs/apps/build/sidekick/build-app-actions.md
- [LAUNCH] https://shopify.dev/docs/api/app-home/latest/apis/user-interface-and-interactions/sidekick-api.md
- [TOOLS] https://shopify.dev/docs/api/app-home/latest/apis/user-interface-and-interactions/tools-api.md
- [GA] https://shopify.dev/changelog/sidekick-app-extensions-available-today.md (2026-06-17)
- [INTENT-ONLY] https://shopify.dev/changelog/sidekick-can-now-invoke-app-intents-without-tools.md (2026-09-28)
- [FULLPAGE] https://shopify.dev/changelog/app-intents-on-admin-app-intent-link-now-open-as-a-full-page-navigation.md (2026-08-19)
- [LAUNCH-CL] https://shopify.dev/changelog/start-sidekick-conversations-from-your-app.md (2026-10-28)
- [DIST] https://shopify.dev/docs/apps/launch/distribution.md
- [TOKENS] https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens.md
- [IDTOK] https://shopify.dev/docs/apps/build/authentication-authorization/id-tokens.md
- [AEXT] https://shopify.dev/docs/api/admin-extensions/latest.md (api_version 2026-10)
- [AI] https://shopify.dev/docs/apps/build/ai.md
- [ORD-EXT] https://shopify.dev/docs/api/admin-extensions/latest/targets/orders.md
- [EXT-LIST] https://shopify.dev/docs/apps/build/app-extensions/list-of-app-extensions.md
- [DEPLOY] https://shopify.dev/docs/apps/launch/deployment/deploy-app-versions.md
- [IPAL] https://shopify.dev/docs/apps/build/dev-dashboard/ip-allowlist.md
- [ADMIN-LINKS] https://shopify.dev/docs/apps/build/admin/admin-links/create-admin-links.md
- [DISC-CL] https://shopify.dev/changelog/use-app-intents-for-your-discount-app.md
- [SHIP-TYPE] https://raw.githubusercontent.com/Shopify/app-intent-types/main/types/application-shipment.md

Blocked or missing during research:
- help.shopify.com (all Sidekick pages): proxy 403 / ENOTFOUND.
- extensions.shopifycdn.com JSON schemas: 403.
- shopify.dev/llms.txt: 301 to a 404.
- /docs/apps/build/sidekick/{faq,limitations,requirements,…}.md: 404.
- No reference pages exist for the `admin.app.intent.*` targets: 404, and they are absent from the 2026-10 and 2026-04 target lists.

---

## 1. Verdict per capability

| Capability | Officially supported? | Evidence (URL + quote) | Consequence for us |
|---|---|---|---|
| Status / opt-in / preview | **Yes. GA, no opt-in** | [GA] "All app developers can now build Sidekick app extensions." [INTENT-ONLY] "There's no feature preview, permission, or scope condition attached to this… it isn't tied to an API version" | No preview flag to request. Admin API 2026-10 is irrelevant to eligibility. |
| App data tools (`admin.app.tools.data`) | **Yes, with limits** | [DATA] "`admin.app.tools.data` is a special target that is not tied to a Shopify resource and executes headlessly." [SK] "Keep data extensions read-only." | Main channel for questions about orders, waybills, stock, production and finance. Read-only. ≤1 s, ≤4,000 tokens. Runs in Shopify's sandbox and calls our backend cross-origin. |
| App actions (intents: `admin.app.intent.link` / `.render`) | **Yes, with limits** | [ACT] "`admin.app.intent.link`: Navigates the merchant to a URL in your app." [ACT] "Declaring an unsupported `type`… causes `shopify app deploy` to reject the extension" | An action only opens our page with pre-filled context; it executes nothing. Intent types come from Shopify's fixed list: `application/shipment`, `application/packing-slip`, `application/invoice`, `application/return` and `shopify/InventoryTransfer` fit. `shopify/Order` is import only. There is no type for "receive production", "receive stock" or "finance". |
| Tools API (`shopify.tools.register`) | **Yes, with limits** | [TOOLS] "Tools must be pre-declared statically in a json schema file linked in a Sidekick app extension's `shopify.extension.toml`." [ACT] "execute *while the intent's destination page is open*" | Only binds handlers for tools declared in a deployed extension. In App Home they work only on the intent destination page while it is mounted. On ordinary pages, or in a conversation started by Launch: **UNKNOWN**. |
| Launch API ("Ask Sidekick" button) | **Yes, with limits** | [LAUNCH] "message… can be at most 5,500 characters… Hidden context or instructions… aren't supported." Refused: "acting on orders… bulk-editing resources… harvest store, customer, or financial data" | The button may pre-fill questions only, never "create waybills for…". Show it only after `isEnabled()`. It cannot work in `/demo`, which has no App Bridge. |
| Custom distribution (Dev Dashboard, single store) | **UNKNOWN (inferred yes)** | [DIST] only legacy admin-created custom apps "Can't use app extensions". No Sidekick page mentions distribution type. [GA] "All app developers" | Go/no-go item. Confirm on a dev store (Sidekick event OK in Dev Dashboard logs, the app shows up in Sidekick, `isEnabled()` is true), then on the merchant store. |
| Required merchant plan / region | **UNKNOWN** | [SK] "Sidekick isn't available on every store" (conditions not documented; help.shopify.com blocked) | Owner must check the Help Center or test on the actual store before we commit. |
| Ukrainian language | **UNKNOWN** | No shopify.dev statement. Only the admin_link `name` is localizable ([ADMIN-LINKS] "Supports localization when the value starts with `t:`") | Tool descriptions and instructions will be English. Tool inputs are structured (order numbers, ISO codes, enums), so our side does not depend on language. Whether Sidekick understands and answers in Ukrainian must be tested. |
| Mobile (Shopify app iOS/Android) | **Launch API: yes, with limits. Extensions: UNKNOWN** | [LAUNCH] "available… in the Shopify mobile app for iOS and Android… isn't available… in every version"; "`open` and `isOpen` aren't available yet". [DISC-CL] link discount flows "supported in Shopify admin on the web" | Plan for web first. Owner tests the phone app. |
| Writes / mutations from Sidekick | **Yes, with limits (action extensions only, merchant confirms)** | [SK] "Mutations belong in action extensions, where the merchant confirms the change." [ACT] "The merchant clicks **Save** themselves; Sidekick never commits silently." | All writes happen in our UI on a human click. Sidekick-side tools may only stage form state. |
| Confirmations | **Policy only. No platform dialog documented** | [SK] "Don't… bypass the merchant's confirmation when Sidekick acts on their behalf." | We implement our own confirmation: a server-issued preview bound to actor, input digest and expiry, plus a human click. Our existing `confirmed: boolean` (`runAssistantTool`) must never be settable via Sidekick. |
| Staff permissions | **UNKNOWN whether Sidekick filters. ID token identifies the user only** | [TOKENS] ID token "carries no permissions". [ACT] "authorize the shop, staff member, and referenced resources, reload current state, and ask the merchant to confirm" | Every tool call is checked on our server: `sessionToken.sub` → `resolveShopifyActor` → `requirePermission` / `requireFinance`. Staff asking finance questions get 403. |
| Reuse our assistant registry / an MCP server | **No** | [DATA] "Existing MCP servers can't be reused directly with Sidekick." | Generate `tools.json` statically from our zod catalog. |
| External API (Telegram/WhatsApp → Sidekick) | **No (none found)** | [AI] "Merchants use AI assistants like Sidekick to get work done in the admin…". No external Sidekick API page exists (guessed URLs 404). Launch works only inside the embedded admin. | Future bots use our own backend command layer, our own identity mapping and our own LLM, not Sidekick. |
| Custom UI / progress bar inside Sidekick | **No** | [DATA] "Sidekick doesn't currently render custom UI from extension responses" | Progress lives on our page. Sidekick can report status text via a read tool. |
| Knowledge base uploaded into Sidekick | **No such feature documented** | Only `instructions.md` (2,048 tokens) and tools ([SK] limits) | Knowledge base = our own read tool plus `instructions.md`. |
| Admin UI extensions on orders (non-Sidekick fallback) | **Yes, no review** | [EXT-LIST] "Admin actions… No" review. [ORD-EXT] selection action receives "`data.selected`" | Optional fallback: a bulk action from the Shopify order list. Needs `read_all_orders` for orders older than 60 days and protected customer data. |
| Our prerequisites | **Partly met** | [DATA] "Shopify CLI 3.90.0 or later"; "legacy OAuth install flow doesn't work"; "Add `https://extensions.shopifycdn.com` to your app's CORS allowlist". [SK] "`extensions_summary`… Omitting this field produces a validation error" | Repo state: no CLI, no `[sidekick]` section, no `extensions/` directory, no CORS route, `client_id = ""`. Managed install is unverified. Token exchange is OK: local code uses it unless distribution is `ShopifyAdmin`, and `addEmbeddedFeatures` drops `sessionToken` for `ShopifyAdmin`, so do **not** switch to `ShopifyAdmin`. |

## 2. Hard limits and allocation

### Official limits

| Limit | Value | Quote / source |
|---|---|---|
| Tools per app | 20, shared by data and action extensions | [ACT] "You can register a maximum of 5 intents and 20 tools for each app. The tool limit is shared across all extension types (data and action)." |
| Intents per app | 5 | same |
| Tool name / description | 64 / 512 characters | [DATA] "Each tool `name` can be up to 64 characters. Each tool `description` can be up to 512 characters." |
| Extension description / `extensions_summary` / `instructions.md` | 256 / 256 / 2,048 tokens | [SK] limits table |
| Response size | 4,000 tokens | [DATA] "approximately 16,000 characters… it will be rejected and the merchant won't see any results" |
| Response time | data 1 s, actions 3 s | [SK] "App data: 1 second, App actions: 3 seconds". [DATA] "may be skipped by Sidekick". [app-tools target, 2026-10] "Aim for responses within a few hundred milliseconds." |
| Query string | 500 characters (meaning not explained) | [SK] limits table |
| Apps per user | 20 | [SK] "up to 20 apps for each user on a store" |
| UI extension bundle | 64 KB | [AEXT] "can't exceed 64 KB" |
| ID token lifetime | 1 minute | [IDTOK] "expire one minute after they're issued" |
| Launch message | ≤ 5,500 characters; rate limited (no numbers published) | [LAUNCH] |
| Version floors | CLI ≥ 3.90.0 (data); ≥ 3.94.0 for `app_action` (render); render needs API ≥ 2026-04 | [DATA], [ACT] |

Our conservative engineering budgets are design assumptions, because the tokenizer is unknown and Cyrillic is likely more expensive:
- tool responses ≤ 8,000 characters, mostly ASCII codes and numbers;
- `extensions_summary` ≤ 700 characters;
- `instructions.md` ≤ 5,500 characters;
- p95 data-tool server time ≤ 700 ms;
- intent URLs ≤ 500 characters, so we pass filters rather than ID lists.

### Allocation: 17 of 20 tools, 4 of 5 intents (3 tools and 1 intent kept in reserve)

**Data extension `ot-sidekick-data`: 15 read-only tools, all `risk: read`.** Every tool returns codes, counts, order numbers and `app:` links. Customer names, addresses, phones, emails and notes are never returned.

Logistics and orders (6):
1. `ot_orders_find`: orders by status, country, has-problems or no-waybill (wraps `find_orders`; `orders.view`).
2. `ot_order_status`: one order by number: status, open problem codes, waybill and tracking state, packing state, link. `get_order` with PII stripped.
3. `ot_problems_summary`: open problems grouped by category, code and source, including tracking (`queryProblems`; `problems.view`).
4. `ot_waybill_candidates`: dry run of which orders can get a waybill and which are blocked, with reason codes such as validation, `carrier_not_configured`, shipper settings and pending lines. Returns a resource link with mimeType `application/shipment` into the bulk page.
5. `ot_shipments_overview`: created-but-not-handed-over, delivery problems, carrier-deleted, stale tracking.
6. `ot_operation_status`: progress of a bulk operation, either the latest one or by id. Staff see their own; the owner sees all.

Warehouse and production (4):
7. `ot_stock`: mode `summary | item | low` (wraps the `stock_summary`, `item_stock` and `low_stock` commands).
8. `ot_production_status`: batches by status, no costs.
9. `ot_restock_recommendations`: the `recommendations` command, no costs.
10. `ot_packing_queue`: queue counts by tab and priority.

Finance, owner only, numbers passed through from our finance module (4):
11. `ot_finance_summary`: `finance_summary` (preset or period ≤ 366 days).
12. `ot_finance_order`: `finance_order` by order number.
13. `ot_finance_breakdown`: dimension `top | shipping | partners`. Merges three commands to save tool slots.
14. `ot_finance_attention`: `finance_attention` (missing costs, unclosed months).

Knowledge (1):
15. `ot_help`: search our curated how-to articles (uk/en) and return short snippets plus app links. Today `NullKnowledgeBase` returns nothing, so the content must be written.

**Action extension `ot-sidekick-actions`: 2 staging tools**, registered with `shopify.tools.register` on the intent pages. They only stage state and never submit.

16. `ot_batch_stage_selection`: set or adjust the filter and exclusions on the bulk waybill page.
17. `ot_shipment_stage_action`: pre-select cancel, reissue, reconcile or manual link, plus a reason, on the shipment page.

**Intents: 4 used, 1 reserve.** Assumption: each type:action pair counts as one intent (**UNKNOWN**, conservative).
1. `application/shipment` `create` → `/app/waybills/batch?status=…&country=…`. Bulk flow: filter, server preview, one confirmation, background job, progress.
2. `application/shipment` `edit` → `/app/sidekick/shipment/{id}`. Opens the order's waybill panel with the existing confirm buttons.
3. `application/packing-slip` `create` → `/app/picking/print` (existing, ≤ 50 orders).
4. `application/invoice` `create` → `/app/orders/{id}/invoice` (existing customs invoice print).
5. Reserve: `application/return` `create`, for the owner to decide.

Caveat: the `application/shipment` schema is "a stub at this stage" ([SHIP-TYPE]: only `id`, `additionalProperties: true`), and the canonical JSON schemas could not be read. Whether our extra filter fields are accepted is UNKNOWN until `shopify app deploy --no-release` validates them.

**Grouping of bulk operations.** Every bulk write follows one path:
1. A read tool returns a count, a sample of order numbers, and a resource link or intent.
2. The intent opens our page.
3. The page's server action recomputes candidates from current state and stores a `bulk_operations` row (`previewed`, actor, sorted-ID digest, count, `expires_at`).
4. One human click confirms. A compare-and-set moves the row `previewed → queued`; it requires the same actor and an unexpired preview.
5. A job processes the items.
6. Progress appears on the page and through `ot_operation_status`.

We pass filters, not ID lists, because of the 500-character query string limit. Stage 7 scope is waybill creation (≤ 100 orders, today's `createWaybills` cap). The same `kind` column lets bulk validate (≤ 200) be added later. Documents stay synchronous: labels ≤ 25 per PDF (`MAX_LABEL_ORDERS`), print ≤ 50.

Warehouse and production writes (receive stock, defects, production receipt): no intent type fits. Reusing `shopify/InventoryTransfer` for internal receipts would misrepresent the action, and our Shopify push is off. Data tools therefore return `app:` deep links ([DATA] "Sidekick can link to pages in your embedded app… `app:` protocol") to our existing forms, optionally pre-filled by query parameters. The human confirms there with the existing preview → confirmed flow. `receive_production` stays `assistantRisk: "critical"`.

## 3. Architecture

```
Shopify admin (web)
 ├─ Sidekick ──(headless sandbox, origin https://extensions.shopifycdn.com)──► extensions/ot-sidekick-data/src/index.ts
 │                                                                              fetch('/api/sidekick/tools/<name>', POST JSON)
 │                                                                              (Authorization: ID token added by Shopify)
 ├─ Sidekick intent ─► full-page nav ─► /app/waybills/batch | /app/sidekick/shipment/:id | /app/picking/print | /app/orders/:id/invoice
 │                                     (embedded page: useSidekickIntent + staging tools; human click → React Router action)
 └─ Our embedded app (/app/*, AppProvider loads cdn App Bridge) ─► AskSidekick button → shopify.sidekick.launch()

Backend (Express server.mjs → React Router)
  routes/sidekick-tool.tsx  (/api/sidekick/tools/:tool, outside /app and /demo layouts; POST + OPTIONS only)
    1) Origin ∈ {https://extensions.shopifycdn.com, app origin}, else 403 (checked BEFORE authenticate.admin)
    2) authenticate.admin(request) → { sessionToken, cors }
    3) require non-empty sessionToken.sub, else 403
    4) resolveShopifyActor(db, sub, OWNER_SHOPIFY_USER_IDS) → ServiceContext
    5) commands/dispatch (channel "sidekick", read-only allowlist)
    6) size guard, then cors(json)
  modules/commands/       catalog (zod in/out, permission, channel), dispatch, projections (PII allowlist), journal, read queries
     └─ reuses runAssistantTool (read tools), runWarehouseCommand (read), runFinanceCommand (requireFinance first)
  modules/bulk-operations/ preview → confirm (CAS) → job "bulk.waybills" → createWaybill per item → progress
  jobs table/worker (existing)    command_journal, bulk_operations, bulk_operation_items (new tables)
```

Notes on each part:

- **Extension directories.** `extensions/ot-sidekick-data/` holds `shopify.extension.toml` (type `ui_extension`, target `admin.app.tools.data`, `tools = "./tools.json"`, `instructions = "./instructions.md"`, a required `description`), `src/index.ts` and `tools.json`. `extensions/ot-sidekick-actions/` holds `shopify.extension.toml` (target `admin.app.intent.link`, the URL and the intents) and `tools.json` with the 2 staging tools. Both `tools.json` files are **generated** from `modules/commands/catalog.ts` with `z.toJSONSchema`, the same approach as `toolDefinitionsFor`. A test keeps them in sync. `src/index.ts` must be a tiny fetch shim with no zod and no app imports, to stay under the 64 KB bundle limit.
- **`shopify.app.toml`.** Add `[sidekick] extensions_summary = "…"`. The app-configuration reference does not document this section, but the Sidekick guide requires it; that is a doc inconsistency. **Deploy caution:** `shopify app deploy` releases "a snapshot of your app configuration and all extensions" ([DEPLOY]). The repo toml has `client_id = ""` and example.com URLs, so the owner must link a separate dev config first (`shopify app config link`) and run `--no-release` before any release.
- **CORS, checked against local code.** `authenticate.admin` already answers `OPTIONS` with 204 and CORS headers (`respond-to-options-request.mjs`). Its `cors` helper sets `Access-Control-Allow-Origin: *` whenever the Origin differs from appUrl (`ensure-cors-headers.mjs`). Our route must therefore apply its own Origin allowlist first. `*` is acceptable because auth is a bearer token, not cookies.
- **Why a separate route.** `getRequestContext` returns 404 for paths outside `/app` and `/demo` (`modeFromPath`), and its `isSameOrigin` guard would reject the sandbox origin. A small `server/sidekick-context.server.ts` reuses `getProductionRuntime`, `authenticate.admin` and `resolveShopifyActor`, which is already exported.
- **Empty `sub`.** `resolveShopifyActor` maps an empty `sub` to an `unknown` staff actor that has the default staff permissions. The Sidekick route must reject an empty `sub`. Whether Sidekick sandbox ID tokens always carry `sub` is UNKNOWN; [IDTOK] says `sub` is "The user the token was issued for".
- **Intent pages** are ordinary `/app` pages, so `authenticate.admin` and the React Router Origin check apply. Writes go only through page actions triggered by a human click. Intent handling:
  - read `shopify.intents.request.value`;
  - finish with `shopify.intents.response.ok/closed`;
  - keep the pathname unchanged during the flow, because a pathname change inside an intent modal closes it silently ([ACT]). Progress therefore uses a query parameter or component state.
- **Command layer.** `modules/commands/dispatch.server.ts` exposes `executeCommand(ctx, {channel, name, input})`. Channels are `sidekick` now; `telegram` and `whatsapp` come later with their own identity resolver (a Telegram user linked to a staff member, approved by the owner) and the same catalog, projections, journal and confirmation-token rules. Sidekick never receives write commands. A later Telegram write flow would use a server-issued confirmation token instead of a raw `confirmed: true`.
- **Command journal.** New table `command_journal`: time, channel, tool, actor id and role, outcome (`ok | forbidden | invalid | not_found | error | too_large`), `duration_ms`, `response_chars`, optional `operation_id`, and a SHA-256 of the canonical input. No raw input, no PII, no amounts. Writes keep using `audit_log` through the existing runners. The journal also measures the 1 s budget. [DATA] notes the data extension "can be called programmatically for Shopify search in the admin", so call volume may be higher than chat usage alone.
- **PII minimisation.** Each tool has a strict zod output schema, i.e. an allowlist projection.
  - Never returned: customer names, addresses, city or postal code, phone, email, notes, any customer free text (this also blocks prompt injection; [SK] forbids "embedded directives… or customer data the caller didn't request"), and by default waybill or tracking numbers (owner decision).
  - Order numbers and ISO country codes are returned.
  - A test scans every tool response for seeded fake PII values and for forbidden key names, reusing the finance analyst key blocklist.
- **Finance gating.**
  - Finance tools call `runFinanceCommand`, which runs `requireFinance` first (owner role plus permission). Staff get a 403 JSON response.
  - Numbers are passed through unchanged, with their state (actual / partial / forecast / missing / …), `profitLabelFor` labels, period and currency, plus an `app:` link to the finance page for verification. No arithmetic happens in the Sidekick layer; null stays null.
  - Limitation: Sidekick usually presents "a text summary, not raw JSON" ([ACT]), so verbatim quoting **cannot be guaranteed**. We mitigate with `instructions.md` ("quote values as given, never compute, say 'no data' for missing") and links to the page.
  - The F8 rule still holds: `modules/commands` must import no `INTERNAL_POSTING_FUNCTIONS`, enforced by a new scanner test.
  - Latency: the finance panel uses about 71 queries, so the heavy dashboard must not sit behind a 1 s tool. Use the command-sized services, give each tool a query budget, and serve closed months from snapshots.
- **Bulk job.**
  - Job type `bulk.waybills` is processed in chunks with a deadline. It re-resolves the **stored actor** (not `SYSTEM_ACTOR`) and re-checks `orders.bulk` + `waybills.create` before each chunk.
  - Each order goes through `createWaybill(…, {source: "bulk"})`, which is already idempotent per order (one active shipment, stable `carrierReference`, `already_exists`).
  - One running waybill batch at a time. Cancel stops queued items only.
  - The production worker exists only with Shopify keys and `DATABASE_URL`. In demo there is no worker, so either "pump on poll" (each progress poll processes ≤ N items) or a demo-only worker. Owner/lead decision.
  - Production carrier gating stays: without `NOVA_POST_SHIPMENTS_ENABLED=true` the preview shows `carrier_not_configured` and confirmation is disabled.
- **Ask Sidekick button.** `components/ask-sidekick.tsx` in the shell.
  - Rendered only if `window.shopify?.sidekick` exists and `await isEnabled().catch(() => false)` is true, so it is never shown in `/demo`.
  - Prompts are fixed per section and localized uk/en: questions only, no URLs, no PII, no bulk or order actions.
  - Called on click only.
  - `sidekick.launch:` errors are shown to the user. Other errors are never retried automatically ([LAUNCH]).
- **Distribution setting.** Keep `AppDistribution.AppStore` for now. `ShopifyAdmin` would remove `sessionToken`, as verified locally. The effect of `SingleMerchant` was not researched (UNKNOWN).

## 4. What cannot be done, and the nearest supported alternative

1. **Sidekick from Telegram or WhatsApp.** No external API exists ([AI]; Launch is embedded-only). Alternative: our backend command layer with our own identity mapping and our own LLM provider (later stage, owner's permission and budget), calling the Admin API with the offline token ([TOKENS] "For background processing and server-to-server operations… use an offline access token").
2. **Sidekick executing writes directly, or a data tool that writes.** Forbidden ([SK], [DATA]). Alternative: intent → our page → server preview → human click.
3. **Custom intent types** (production receipt, stock receipt, order validation). Rejected at deploy ([ACT]). Alternative: `app:` deep links to our forms; existing types for shipment, packing slip and invoice.
4. **Acting on Shopify orders via `shopify/Order`.** Import only ([ACT]). Alternative: `application/shipment` for waybills; order edits stay on our pages.
5. **Pre-filled launch prompts like "create waybills for all paid orders".** Refused ("acting on orders", "bulk-editing"). Alternative: the button asks a question; Sidekick then offers our `application/shipment create` intent. Whether Sidekick's own safety layer allows that offer in a normal chat is UNKNOWN (dev-store test).
6. **Progress bars, tables or custom UI in Sidekick.** Not rendered ([DATA]). Alternative: our progress page plus `ot_operation_status`.
7. **Long synchronous bulk work in a tool** (100 orders × up to 15 s carrier timeout). Violates the 1 s / 3 s limits. Alternative: the job queue.
8. **Plugging in our existing assistant registry or an MCP server.** Not possible ([DATA]). Alternative: generated static `tools.json` and a fetch shim.
9. **Hidden context in a launch.** Not supported. Alternative: visible, PII-free context in the message text.
10. **Guaranteed Ukrainian, guaranteed staff filtering by Sidekick, guaranteed verbatim finance figures.** Not documented. Alternatives: structured inputs, server-side permission checks, links back to our pages as the source of truth.
11. **Uploading a knowledge base into Sidekick.** Not documented. Alternative: the `ot_help` tool plus `instructions.md` (2,048 tokens).
12. **End-to-end real waybill creation on the dev store.** Forbidden by project rules: no real waybills, and the test carrier is demo only. Alternative: the full bulk flow is verified in demo E2E without Sidekick; on the dev store, verify through the preview showing `carrier_not_configured`. A non-demo sandbox carrier would change an invariant and needs the owner's decision.
13. **Repository and platform blockers.**
    - Shopify CLI ≥ 3.90 is not installed.
    - The toml is unlinked and has no `[sidekick]` section.
    - Managed install is unverified.
    - **IP allowlist:** "IP allowlists are required for custom apps that you install on stores outside your organization… November 20, 2026: The app must have an IP allowlist" ([IPAL]). This applies to new installs from 2026-11-20 and existing installs from 2027-01-01. It is not Sidekick-specific, but it blocks installing on the merchant store if the app was not created in the store's own organization.
14. **Data retention or training use of tool responses.** Not documented. Alternative: send no PII. Whether finance figures may go to Shopify's AI is an owner decision.

## 5. Implementation plan (6 work packages, disjoint file ownership)

Order: **S7-0** → (**S7-1**, **S7-3**, **S7-4** in parallel) → **S7-2** → **S7-5**. All tests use Vitest + PGlite, with PostgreSQL via `TEST_DATABASE_URL` for performance and lock tests. App Bridge is mocked as `window.shopify` (`sidekick.isEnabled/launch`, `tools.register`, `intents.request/response`). `~/shopify.server` is mocked as `authenticate.admin → {sessionToken:{sub}, cors}`. No real store is used.

**S7-0 Contracts and schema.**
- Owns: `docs/stage7-design.md`; `app/modules/commands/catalog.ts` and `limits.ts`; stage 7 tables in `app/db/schema.ts` plus the generated `drizzle/*` migration; the `app/routes.ts` entries `api/sidekick/tools/:tool`, `waybills/batch`, `operations/:operationId` and `sidekick/shipment/:shipmentId`, all declared before `:section`; stub files, whose ownership then passes to S7-2, S7-3 and S7-4.
- Tests in `tests/stage7/catalog-limits.test.ts`:
  - ≤ 20 tools including action tools, ≤ 5 intents;
  - name regex and ≤ 64 characters; description ≤ 512 characters;
  - intent schemas contain no `required`;
  - every data-extension tool has `risk === "read"`;
  - output schemas are strict, with no PII key names;
  - the migration applies.

**S7-1 Command layer, projections, journal, read queries, knowledge base.**
- Owns: `app/modules/commands/{dispatch,journal}.server.ts`, `projections/*`, `queries/*` (waybill-candidates dry run, shipments overview); `app/modules/knowledge-base/**` (articles in uk/en plus search).
- Tests:
  - permission matrix: owner, staff, deactivated staff, and a forged staff actor with `finance.view`, which must get 403;
  - write commands are unreachable on channel `sidekick`;
  - PII scan of every tool response against seeded fake customers;
  - worst-case response ≤ 8,000 characters (e.g. 500 seeded orders);
  - finance outputs equal `runFinanceCommand` outputs; missing stays null with a state, never 0; `profitLabelFor` label present;
  - journal rows contain no PII and no amounts;
  - per-tool query budget on PostgreSQL;
  - F8 import scan of `modules/commands`.

**S7-2 Sidekick HTTP endpoint.**
- Owns: `app/routes/sidekick-tool.tsx`, `app/server/sidekick-context.server.ts`.
- Tests:
  - OPTIONS from `extensions.shopifycdn.com` returns 204 with CORS;
  - OPTIONS or POST from any other origin returns 403 and `authenticate.admin` is never called;
  - a 401 Response from authenticate passes through with CORS;
  - empty `sub` returns 403;
  - unknown tool returns 404; GET returns 405; input over 8 KB returns 413;
  - staff calling a finance tool gets 403 JSON;
  - an ok response carries ACAO;
  - an internal error returns `error.generic` without SQL text;
  - there is no `/demo` equivalent route;
  - a journal row is written on every outcome.

**S7-3 Bulk operations: waybill batch, job, progress.**
- Owns: `app/modules/bulk-operations/**`; the added job-type lines in `app/modules/shopify-sync/jobs.ts` and the handler map (minimal edit); `app/pages/waybill-batch.tsx`, `app/pages/operation-status.tsx` (JSON, same-origin); `app/i18n/messages/*/batch*`; demo processing.
- Tests:
  - the preview is bound to actor, ID digest and expiry; another actor, an expired preview or a tampered set is refused;
  - a double confirm creates one operation (CAS);
  - only one running batch at a time;
  - a crash mid-run followed by resume creates no duplicate active shipment;
  - permission revoked after confirm → remaining items are refused;
  - `carrier_not_configured` → confirm is disabled and no operation is created;
  - cap of 100 orders;
  - cancel stops queued items only;
  - progress counts are correct;
  - `jobs.last_error` uses `jobErrorMessage`;
  - the page action requires `orders.bulk` + `waybills.create`;
  - demo processing completes.

**S7-4 App Bridge client layer.**
- Owns: `app/lib/app-bridge.client.ts` (safe typed accessor), `app/components/ask-sidekick.tsx`, one insertion line in `app/components/shell.tsx`, `app/hooks/use-sidekick-intent.ts` and `use-staging-tools.ts`, `app/pages/sidekick-shipment.tsx`, `app/i18n/messages/*/sidekick*`. Optional and owner-approved: query-parameter prefill on the warehouse and production forms.
- Tests:
  - the button is hidden when `shopify` or `sidekick` is undefined, or when `isEnabled` returns false or rejects;
  - a click calls `launch` once with a message ≤ 5,500 characters, no URL and no PII (the prompt builder accepts only section codes and order numbers);
  - a `sidekick.launch:` error is shown; any other error is shown as "may have been sent" and is not retried;
  - intent hook: a null value is a no-op; confirm calls `response.ok({operationId})`; cancel calls `response.closed()`;
  - `register` cleanup runs on unmount;
  - staging handlers never issue a non-GET fetch (spy);
  - the pathname is unchanged during the intent flow.

**S7-5 Extensions, config, docs and owner test guide.**
- Owns: `extensions/**`; the `[sidekick]` section of `shopify.app.toml`; `scripts/gen-sidekick-tools.mjs`; `scripts/e2e-stage7.mjs` (demo bulk flow on desktop and phone widths); `docs/stage7-testing.md`, `docs/sidekick-readiness.md`; `package.json` scripts, plus the `@shopify/cli` devDependency only if the owner agrees.
- Tests:
  - generated `tools.json` equals the committed files;
  - `[sidekick] extensions_summary` exists and is within budget; description and `instructions.md` are within budget;
  - esbuild bundle of each `src/index.ts` (esbuild is already in node_modules) is < 64 KB gzip and has no `app/` imports;
  - the extension only fetches `/api/sidekick/tools/<catalog name>`;
  - intent types are in the allowed list, ≤ 5, and their URLs exist in `routes.ts`;
  - the readiness document has a row per tool.

**Owner verification on a dev store** (after S7-5; never on the main store; `NOVA_POST_SHIPMENTS_ENABLED` stays unset):
1. Read the Help Center Sidekick pages, or allow help.shopify.com in the environment. Note the plan, region and language conditions, and whether the merchant store qualifies.
2. Install Shopify CLI ≥ 3.90 and check with `shopify version`. Create a dev store. Link a **dev** app config (`shopify app config link`). In the Dev Dashboard, confirm the app uses Shopify-managed install, not the legacy flow.
3. Run `shopify app dev` and open the dev store admin directly; the `p` shortcut is not supported. In the Dev Dashboard logs, check for a "Sidekick event" with security scan OK.
4. In Sidekick (web), ask in **Ukrainian** and then in English: "Які замовлення без накладних?" and "Скільки товару X на складі?". Record whether the app is offered, which tool ran (journal and console), the answer language, and the response time.
5. Repeat as a **staff** account: a finance question must be refused, and order questions must work only within staff rights.
6. Ask Sidekick to create waybills. Check that it opens `/app/waybills/batch`, that the preview shows `carrier_not_configured`, and that confirmation is disabled.
7. Check the Ask Sidekick button: shown only where Sidekick is enabled; launches a question; nothing happens on page load.
8. Repeat steps 4 and 7 in the Shopify mobile app (iOS or Android).
9. Compare finance answers with the finance page and note any paraphrasing or recomputation.
10. Run `shopify app deploy --no-release` on the dev app. Confirm intent validation passes (our filter fields on `application/shipment`) and that no blocking email arrives. Release only after step 9 is acceptable.
11. In demo, run `npm run test:e2e:stage7` for the full bulk-with-progress flow with the test carrier.

## 6. Open questions for the owner

1. Do you give permission to start stage 7 in this scope? Per CLAUDE.md, the stage needs your go-ahead.
2. Will you accept that Sidekick availability for your plan, region and Ukrainian is unconfirmed? If the dev-store test fails on any of these, should we stop, or keep only the bulk page and job, which are useful without Sidekick?
3. May finance figures (aggregates only, no PII) be sent to Shopify Sidekick, given that retention and training use are undocumented? If not, the 4 finance tools are dropped, which frees 4 slots.
4. PII policy for tool answers: order numbers and country codes are on by default. Should waybill or tracking numbers be included or excluded (default: excluded)?
5. Which tools may staff use through Sidekick? Proposal: logistics, warehouse, production and help, but no finance.
6. Bulk policy: maximum orders per batch (100 today)? Only one batch at a time? Should cancel apply only to queued items?
7. How long should the command journal be kept (proposal: 180 days)?
8. Was the Dev Dashboard app created in the store's own organization? If not, an IP allowlist for our hosting is mandatory ([IPAL]).
9. Should the Shopify CLI be pinned as a devDependency, or installed globally?
10. Who writes and approves the help articles (uk/en) behind `ot_help`?
11. Should the 5th intent be reserved for `application/return`?
12. In demo there is no job worker. Do you accept "progress poll processes the next items" or a demo-only worker?
13. May a non-demo sandbox carrier exist only on the dev store? This would change the invariant that the test carrier is demo only. Without it, the dev-store test stops at the preview.
14. The Telegram/WhatsApp path will need its own LLM provider and budget in later stages, since Sidekick cannot serve it. Confirm this is planned separately.

Repo facts I checked myself (read-only):
- `/home/user/onetunne-logistics/app/routes.ts` (no Sidekick routes; `:section` catch-all comes last);
- `/home/user/onetunne-logistics/app/server/context.server.ts` (`getRequestContext`; exported `resolveShopifyActor`; empty `sub` becomes `unknown` staff);
- `/home/user/onetunne-logistics/node_modules/@shopify/shopify-app-react-router/dist/esm/server/authenticate/helpers/ensure-cors-headers.mjs` (ACAO `*`) and `respond-to-options-request.mjs` (204);
- `/home/user/onetunne-logistics/node_modules/@shopify/shopify-app-react-router/dist/esm/server/authenticate/admin/authenticate.mjs` (`sessionToken` omitted for `ShopifyAdmin`);
- `/home/user/onetunne-logistics/shopify.app.toml` (no `[sidekick]`);
- `/home/user/onetunne-logistics/server.mjs` (no CORS middleware);
- there is no `/home/user/onetunne-logistics/extensions` directory.
