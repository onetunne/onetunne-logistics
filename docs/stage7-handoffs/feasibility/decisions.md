# Stage 7 — lead decisions (defaults; the owner may change them)

Based on report.md (feasibility, 2026-12-02) and verdicts.json (12 claims re-checked by skeptics).

D1 Finance via Sidekick: YES (owner explicitly asked). Owner-only (requireFinance first; staff → 403). Numbers passed through
   unchanged from our finance services with their state (actual/partial/forecast/missing/…) and profitLabelFor label; null stays
   null; no arithmetic in the Sidekick layer; every answer carries an app: link to the page that shows the same number.
D2 PII: never return customer names, addresses, city/postal code, phone, email, notes, any customer free text. Return order
   numbers, ISO country codes, status/problem codes, counts, sums (finance, owner only). Waybill/tracking numbers: excluded.
D3 Staff via Sidekick: logistics, orders, warehouse, production, help — exactly within existing permissions; finance — owner only.
D4 Bulk operations: up to 500 orders per operation (owner wants "hundreds"); processed by the job queue in chunks with a
   deadline; one running operation per kind at a time; cancel stops queued items only; problem orders are skipped and listed;
   idempotent per order (existing createWaybill guarantees one active shipment). Kinds in stage 7: waybills.create,
   orders.revalidate (safe unambiguous auto-fixes only, existing validation pipeline), orders.resync (re-read from Shopify),
   shipments.refresh_tracking. Documents/printing stay synchronous with existing caps (labels ≤ 25 per PDF, print ≤ 50) — the
   print page splits a larger set into numbered parts.
D5 Command journal retention: 180 days (scheduled cleanup).
D6 Demo: no job worker → bulk operations in demo are processed in-process ("pump": each progress poll / page load processes the
   next chunk), demo only.
D7 No non-demo sandbox carrier (invariant kept: test carrier = demo only). Real Nova Post creation stays behind
   NOVA_POST_SHIPMENTS_ENABLED (unset).
D8 Shopify CLI is NOT added as a dependency; the owner uses `npx @shopify/cli@latest` (≥ 3.94) per docs/stage7-testing.md.
D9 Intents: application/shipment create + edit, application/packing-slip create, application/invoice create; 5th reserved.
D10 Language: tool names/descriptions in English (Sidekick tool selection); instructions.md tells Sidekick to answer in the
   merchant's language and to quote values exactly; tool outputs use codes + short English labels, plus app: links.
D11 Writes never happen inside Sidekick tools: data tools are read-only; staging tools only pre-fill our pages; every write is a
   human click on our page → server action with permission checks → existing services (no duplicated logic). Bulk: server preview
   bound to actor + sorted-ID digest + expiry; one confirmation (CAS previewed → queued).
D12 Endpoint /api/sidekick/tools/:tool (POST/OPTIONS): Origin allowlist {https://extensions.shopifycdn.com, app origin} BEFORE
   authenticate.admin; empty sessionToken.sub → 403; journal row for every outcome; size guard (responses ≤ 8 000 chars).
D13 Universal command layer app/modules/commands (catalog with zod in/out, channel, permission, risk) reused later by Telegram
   (stage 8, with its own identity mapping and confirmation tokens); Sidekick channel = read-only allowlist.
D14 Knowledge base: curated ONE TUNNE help articles uk/en in the repo (no PII), searched by tool ot_help; future support-manager
   AI (stage 10) reuses it.
D15 Keep AppDistribution.AppStore in the server config (ShopifyAdmin would drop sessionToken).
