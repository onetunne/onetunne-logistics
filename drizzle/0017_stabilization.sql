CREATE TABLE "app_leases" (
	"name" text PRIMARY KEY NOT NULL,
	"holder" text NOT NULL,
	"acquired_at" timestamp with time zone DEFAULT now() NOT NULL,
	"renewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "messenger_journal" ADD COLUMN "finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messenger_links" ADD COLUMN "blocked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messenger_links" ADD COLUMN "blocked_code" text;--> statement-breakpoint
ALTER TABLE "messenger_outbox" ADD COLUMN "inflight_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "return_detected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "return_reason" text;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "return_waybill_number" text;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "return_tracking_status" text;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "return_carrier_status_code" text;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "return_status_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "return_last_tracked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "returned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shipments" ADD COLUMN "delivery_unconfirmed_at" timestamp with time zone;--> statement-breakpoint
-- Рядки журналу до міграції вважаються завершеними (обробку повторної доставки дозволяє лише finished_at IS NULL).
UPDATE "messenger_journal" SET "finished_at" = "at" WHERE "finished_at" IS NULL;
