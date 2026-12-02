/**
 * Stage 7 (S7-1): ONE TUNNE help articles in English (D14). How the app works only — no personal data and no shop data.
 * Same slugs as the Ukrainian articles (articles/uk.ts; parity is tested). The owner approves the texts.
 */
import type { HelpArticle } from "../types";

export const EN_ARTICLES: readonly HelpArticle[] = [
  {
    slug: "create-waybill",
    language: "en",
    topic: "waybills",
    audience: "all",
    title: "How to create a waybill",
    summary:
      "A waybill is created for an order in the 'Awaiting review' status (data checked, no blocking problems). Open the order and press 'Create waybill', or use the bulk page. Pressing again never creates a duplicate: one active waybill per order. Creating a waybill is not shipping: 'Handed to carrier' appears only after the parcel is actually handed over. If the carrier is not configured, the button is disabled.",
    keywords: ["waybill", "create", "label", "carrier", "nova post", "shipment", "ttn"],
    links: [
      { path: "/orders", name: "Orders" },
      { path: "/bulk/waybills.create", name: "Create waybills (bulk)" },
    ],
  },
  {
    slug: "bulk-waybills",
    language: "en",
    topic: "waybills",
    audience: "all",
    title: "Bulk waybills (up to 500 orders)",
    summary:
      "The bulk page first shows a preview: how many orders are ready, how many are blocked and why (status, data, carrier, shipper details). One confirmation starts a background queue for exactly that list; the preview is valid for 15 minutes. Progress and the summary are shown on the page. Problem orders are skipped and listed, duplicates never happen. Only one operation of each kind runs at a time. Paid orders that were not checked yet go through the bulk data check first.",
    keywords: ["bulk", "many", "hundreds", "queue", "waybills", "batch", "progress", "mass"],
    links: [
      { path: "/bulk/waybills.create", name: "Create waybills (bulk)" },
      { path: "/bulk/orders.revalidate", name: "Check order data (bulk)" },
    ],
  },
  {
    slug: "cancel-reissue-waybill",
    language: "en",
    topic: "waybills",
    audience: "all",
    title: "Cancel or reissue a waybill",
    summary:
      "Only a created waybill that was not handed to the carrier can be cancelled. If the carrier refuses the cancellation, the waybill stays active - check it in the carrier's account. 'Reissue' cancels the old waybill and creates a new one after a fresh data check; if the new one cannot be created, the app shows why and that the old one was already cancelled. While a waybill is being created or its result is unknown, the order data cannot be changed.",
    keywords: ["cancel", "reissue", "redo", "waybill", "void", "mistake", "again"],
    links: [{ path: "/waybills", name: "Waybills" }],
  },
  {
    slug: "tracking-delays",
    language: "en",
    topic: "waybills",
    audience: "all",
    title: "Tracking, delays and delivery problems",
    summary:
      "Carrier statuses are refreshed automatically, and for single shipments with a button or in bulk. Delays: no waybill for more than 48 h, waybill not handed over for more than 72 h, carrier status unchanged for more than 7 days. Delivery problems and waybills deleted by the carrier appear on the Problems page. 'Handed to carrier' is set only from tracking data or a manager's confirmation.",
    keywords: ["tracking", "track", "status", "delay", "delayed", "delivery", "handover", "parcel", "late"],
    links: [
      { path: "/waybills", name: "Waybills" },
      { path: "/bulk/shipments.refresh_tracking", name: "Refresh tracking (bulk)" },
    ],
  },
  {
    slug: "order-statuses",
    language: "en",
    topic: "orders",
    audience: "all",
    title: "Order statuses",
    summary:
      "Paid -> Awaiting review (data checked) or Needs correction -> Waybill created -> Awaiting picking -> Packed -> Handed to carrier -> In transit / Customs -> Delivered. Also: Delivery problem, Returned, Cancelled. Statuses change only through allowed transitions; creating a waybill is not shipping. Order data can be edited before handover and only without an active waybill.",
    keywords: ["status", "stage", "paid", "review", "correction", "delivered", "cancelled", "order"],
    links: [{ path: "/orders", name: "Orders" }],
  },
  {
    slug: "fix-address-phone",
    language: "en",
    topic: "problems",
    audience: "all",
    title: "How to fix an address, postal code or phone",
    summary:
      "The app fixes only unambiguous things itself: phone or postal code format, copying an existing phone - with change history. Anything ambiguous goes to Problems. Open the order: if there is a suggestion, press 'Accept'; otherwise edit the field in the data form and save - the check runs again. While a waybill is active the data cannot be edited: cancel it first. Many orders can be re-checked in bulk.",
    keywords: ["address", "postal", "zip", "postcode", "phone", "fix", "suggestion", "city", "street"],
    links: [
      { path: "/problems", name: "Problems" },
      { path: "/bulk/orders.revalidate", name: "Check order data (bulk)" },
    ],
  },
  {
    slug: "problems-overview",
    language: "en",
    topic: "problems",
    audience: "all",
    title: "The Problems page",
    summary:
      "All open order problems in one place: categories (address, phone, contact, customs, carrier, Shopify, delivery, warehouse) and sources (data check, carrier, Shopify, tracking, warehouse). Errors block a waybill, warnings do not. Filter by category, country or suggestion; warnings can be hidden in bulk. A problem disappears once its cause is fixed.",
    keywords: ["problem", "problems", "error", "warning", "category", "blocked", "issue"],
    links: [{ path: "/problems", name: "Problems" }],
  },
  {
    slug: "shopify-resync",
    language: "en",
    topic: "shopify",
    audience: "all",
    title: "Re-reading orders from Shopify",
    summary:
      "Orders arrive from Shopify automatically. The 'Read from Shopify again' button (or the bulk operation) queues a read only - nothing changes in Shopify. Changes from Shopify never overwrite an order with a waybill or with your confirmed changes that were not sent yet: then the problem 'Order changed in Shopify' appears and a manager decides.",
    keywords: ["shopify", "sync", "resync", "refresh", "read", "import", "store"],
    links: [
      { path: "/shopify", name: "Shopify sync" },
      { path: "/bulk/orders.resync", name: "Re-read orders from Shopify (bulk)" },
    ],
  },
  {
    slug: "returns",
    language: "en",
    topic: "orders",
    audience: "all",
    title: "Returns",
    summary:
      "Returns are tracked on the Returns page: reason, state and the items that go back to stock or are written off as defective. Units returned to stock become available again after they are received. Only the owner sees the financial effect of a return.",
    keywords: ["return", "returns", "returned", "refund", "defective", "rejected"],
    links: [{ path: "/returns", name: "Returns" }],
  },
  {
    slug: "packing-queue",
    language: "en",
    topic: "packing",
    audience: "all",
    title: "Picking and packing",
    summary:
      "The queue holds orders with a created waybill that are not handed over yet, urgent first. Open an order, scan the items or mark them manually with a reason; 'Packed' when the set is complete (otherwise the owner decides). Packaging materials are written off once. The pick list and the handover list are print-only. Stock is written off when the parcel is actually handed to the carrier.",
    keywords: ["packing", "pack", "picking", "queue", "scan", "packed", "kit"],
    links: [{ path: "/picking", name: "Packing queue" }],
  },
  {
    slug: "print-documents",
    language: "en",
    topic: "packing",
    audience: "all",
    title: "Printing labels, packing slips and invoices",
    summary:
      "Printing is for orders in the packing queue. Carrier labels - up to 25 orders per PDF; packing slips and customs invoices - up to 50. For a larger list the bulk print page splits it into numbered parts. The invoice of a single order is on its order page.",
    keywords: ["print", "label", "labels", "invoice", "slip", "pdf", "sticker", "packing slip"],
    links: [
      { path: "/bulk/documents.print", name: "Print documents (bulk)" },
      { path: "/picking", name: "Packing queue" },
    ],
  },
  {
    slug: "stock-receive",
    language: "en",
    topic: "warehouse",
    audience: "all",
    title: "Stock, reservations and receiving goods",
    summary:
      "Available = on hand minus reserved for orders. Reservations are made automatically for open orders; stock is written off at handover to the carrier. Receiving, defects and stock counts are done on the item page: first a preview of what will change, then a confirmation; each operation runs once. Low stock alerts follow the threshold in the warehouse settings.",
    keywords: ["stock", "inventory", "warehouse", "reserved", "receive", "defect", "count", "available"],
    links: [
      { path: "/warehouse", name: "Warehouse" },
      { path: "/warehouse/materials", name: "Packaging materials" },
    ],
  },
  {
    slug: "production-batches",
    language: "en",
    topic: "production",
    audience: "all",
    title: "Production batches",
    summary:
      "A batch goes through: planned -> in production -> partially received -> received -> closed (or cancelled). Receipts can be taken in parts, good units and defects separately; a received receipt cannot be undone, so a person always confirms it. Batch recommendations use sales speed, production lead time and current stock.",
    keywords: ["production", "batch", "batches", "manufacturing", "receipt", "recommendation", "restock"],
    links: [
      { path: "/production", name: "Production" },
      { path: "/warehouse/analytics", name: "Warehouse analytics" },
    ],
  },
  {
    slug: "sidekick-usage",
    language: "en",
    topic: "sidekick",
    audience: "all",
    title: "Working with Sidekick",
    summary:
      "Sidekick in Shopify admin only reads the app data and prepares actions: it shows orders, problems, stock and batches and opens the right page with a filter. Every change (waybills, cancellation, receiving) is confirmed by a person with a button on our page. Permissions are the same as in the app; finance is owner only. Sidekick never receives customer names, addresses, phones or emails. Every call is recorded in the command journal.",
    keywords: ["sidekick", "ai", "assistant", "chat", "ask", "question", "helper"],
    links: [{ path: "/", name: "Dashboard" }],
  },
  {
    slug: "finance-access",
    language: "en",
    topic: "finance",
    audience: "owner",
    title: "Finance: who sees it and how to read the numbers",
    summary:
      "Only the owner sees finance - in the app and through Sidekick. Every number has a state: actual, partial, forecast, missing. Missing data is never shown as 0; forecast and actual are separate numbers. 'Net profit' is shown only for a closed month with all expenses; otherwise gross or preliminary profit. Check the numbers on the finance page behind the link.",
    keywords: ["finance", "profit", "revenue", "margin", "money", "report", "earnings", "income"],
    links: [
      { path: "/finance", name: "Finance dashboard" },
      { path: "/finance/pnl", name: "Profit and loss" },
    ],
  },
  {
    slug: "close-month",
    language: "en",
    topic: "finance",
    audience: "owner",
    title: "Closing a month",
    summary:
      "A month is closed after the checklist: exchange rates, carrier invoices, expenses, discrepancies. A closed month is kept as a final snapshot and is never recalculated; later changes go to the next period. Only after closing with all expenses does the report show 'Net profit'.",
    keywords: ["close", "closing", "month", "period", "checklist", "snapshot"],
    links: [{ path: "/finance/periods", name: "Finance periods" }],
  },
];
