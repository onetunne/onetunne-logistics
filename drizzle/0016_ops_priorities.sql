CREATE TABLE "issue_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"issue_id" uuid NOT NULL,
	"order_id" uuid,
	"type" text NOT NULL,
	"actor_id" text,
	"actor_name" text,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_events_type_chk" CHECK ("issue_events"."type" in ('opened', 'worsened', 'improved', 'notified', 'resolved', 'auto_resolved', 'reopened', 'dismissed', 'comment')),
	CONSTRAINT "issue_events_note_chk" CHECK ("issue_events"."note" is null or char_length("issue_events"."note") <= 500)
);
--> statement-breakpoint
ALTER TABLE "messenger_cursors" DROP CONSTRAINT "messenger_cursors_source_chk";--> statement-breakpoint
ALTER TABLE "messenger_outbox" DROP CONSTRAINT "messenger_outbox_kind_chk";--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "priority" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "level" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "notified_level" smallint;--> statement-breakpoint
ALTER TABLE "order_packing" ADD COLUMN "picked_by" text;--> statement-breakpoint
ALTER TABLE "order_packing" ADD COLUMN "picked_by_name" text;--> statement-breakpoint
ALTER TABLE "order_packing" ADD COLUMN "picked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issue_events" ADD CONSTRAINT "issue_events_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_events_issue_idx" ON "issue_events" USING btree ("issue_id","created_at");--> statement-breakpoint
CREATE INDEX "issue_events_order_idx" ON "issue_events" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE INDEX "issues_status_priority_idx" ON "issues" USING btree ("status","priority");--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_priority_chk" CHECK ("issues"."priority" between 0 and 3);--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_level_chk" CHECK ("issues"."level" between 0 and 9);--> statement-breakpoint
ALTER TABLE "messenger_cursors" ADD CONSTRAINT "messenger_cursors_source_chk" CHECK ("messenger_cursors"."source" in ('orders', 'issues', 'shipments', 'delays', 'returns', 'stock_alerts', 'production', 'refunds', 'system', 'picking', 'monitoring'));--> statement-breakpoint
ALTER TABLE "messenger_outbox" ADD CONSTRAINT "messenger_outbox_kind_chk" CHECK ("messenger_outbox"."kind" in ('new_order', 'address_problem', 'waybill_error', 'delivery_delay', 'parcel_returned', 'low_stock', 'production_ready', 'refund', 'daily_finance_report', 'system_error', 'picking_card', 'problem_alert', 'daily_ops_report', 'action_result', 'link_event'));