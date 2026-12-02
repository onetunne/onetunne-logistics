CREATE TABLE "bulk_operation_items" (
	"operation_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result_code" text,
	"shipment_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bulk_operation_items_pk" PRIMARY KEY("operation_id","order_id"),
	CONSTRAINT "bulk_operation_items_status_chk" CHECK ("bulk_operation_items"."status" in ('pending', 'done', 'skipped', 'failed', 'already_exists')),
	CONSTRAINT "bulk_operation_items_seq_chk" CHECK ("bulk_operation_items"."seq" between 1 and 500),
	CONSTRAINT "bulk_operation_items_result_chk" CHECK (("bulk_operation_items"."status" = 'pending') = ("bulk_operation_items"."result_code" is null)),
	CONSTRAINT "bulk_operation_items_result_code_chk" CHECK ("bulk_operation_items"."result_code" ~ '^[a-z][A-Za-z0-9_.]{0,79}$')
);
--> statement-breakpoint
CREATE TABLE "bulk_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'previewed' NOT NULL,
	"actor_id" text NOT NULL,
	"actor_role" text NOT NULL,
	"filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ids_sha256" char(64) NOT NULL,
	"item_count" integer NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"error_code" text,
	CONSTRAINT "bulk_operations_kind_chk" CHECK ("bulk_operations"."kind" in ('waybills.create', 'orders.revalidate', 'orders.resync', 'shipments.refresh_tracking')),
	CONSTRAINT "bulk_operations_status_chk" CHECK ("bulk_operations"."status" in ('previewed', 'queued', 'running', 'completed', 'completed_with_errors', 'cancelled', 'expired', 'failed')),
	CONSTRAINT "bulk_operations_actor_role_chk" CHECK ("bulk_operations"."actor_role" in ('owner', 'staff')),
	CONSTRAINT "bulk_operations_ids_sha256_chk" CHECK ("bulk_operations"."ids_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "bulk_operations_item_count_chk" CHECK ("bulk_operations"."item_count" between 1 and 500),
	CONSTRAINT "bulk_operations_expires_chk" CHECK ("bulk_operations"."expires_at" > "bulk_operations"."created_at"),
	CONSTRAINT "bulk_operations_version_chk" CHECK ("bulk_operations"."version" >= 1),
	CONSTRAINT "bulk_operations_finished_chk" CHECK (("bulk_operations"."status" in ('completed', 'completed_with_errors', 'cancelled', 'expired', 'failed')) = ("bulk_operations"."finished_at" is not null)),
	CONSTRAINT "bulk_operations_confirmed_chk" CHECK ("bulk_operations"."confirmed_at" is not null or "bulk_operations"."status" in ('previewed', 'cancelled', 'expired')),
	CONSTRAINT "bulk_operations_started_chk" CHECK ("bulk_operations"."started_at" is not null or "bulk_operations"."status" not in ('running', 'completed', 'completed_with_errors')),
	CONSTRAINT "bulk_operations_error_chk" CHECK ("bulk_operations"."error_code" is null or "bulk_operations"."status" = 'failed'),
	CONSTRAINT "bulk_operations_error_code_chk" CHECK ("bulk_operations"."error_code" ~ '^[a-z][A-Za-z0-9_.]{0,79}$')
);
--> statement-breakpoint
CREATE TABLE "command_journal" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"channel" text NOT NULL,
	"tool" text NOT NULL,
	"actor_id" text,
	"actor_role" text,
	"outcome" text NOT NULL,
	"duration_ms" integer NOT NULL,
	"response_chars" integer,
	"input_sha256" char(64),
	"operation_id" uuid,
	CONSTRAINT "command_journal_channel_chk" CHECK ("command_journal"."channel" in ('sidekick', 'telegram', 'whatsapp')),
	CONSTRAINT "command_journal_tool_chk" CHECK ("command_journal"."tool" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "command_journal_actor_role_chk" CHECK ("command_journal"."actor_role" is null or "command_journal"."actor_role" in ('owner', 'staff')),
	CONSTRAINT "command_journal_actor_chk" CHECK (("command_journal"."actor_id" is null) = ("command_journal"."actor_role" is null)),
	CONSTRAINT "command_journal_outcome_chk" CHECK ("command_journal"."outcome" in ('ok', 'invalid', 'forbidden', 'not_found', 'unknown_tool', 'too_large', 'origin_denied', 'unauthenticated', 'method_not_allowed', 'error')),
	CONSTRAINT "command_journal_duration_chk" CHECK ("command_journal"."duration_ms" >= 0),
	CONSTRAINT "command_journal_response_chars_chk" CHECK ("command_journal"."response_chars" is null or "command_journal"."response_chars" >= 0),
	CONSTRAINT "command_journal_input_sha256_chk" CHECK ("command_journal"."input_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "bulk_operation_items" ADD CONSTRAINT "bulk_operation_items_operation_id_bulk_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."bulk_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bulk_operation_items" ADD CONSTRAINT "bulk_operation_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bulk_operation_items" ADD CONSTRAINT "bulk_operation_items_shipment_id_shipments_id_fk" FOREIGN KEY ("shipment_id") REFERENCES "public"."shipments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bulk_operation_items_seq_uq" ON "bulk_operation_items" USING btree ("operation_id","seq");--> statement-breakpoint
CREATE INDEX "bulk_operation_items_next_idx" ON "bulk_operation_items" USING btree ("operation_id","status","seq");--> statement-breakpoint
CREATE INDEX "bulk_operation_items_order_idx" ON "bulk_operation_items" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bulk_operations_one_active_per_kind_uq" ON "bulk_operations" USING btree ("kind") WHERE "bulk_operations"."status" in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "bulk_operations_actor_idx" ON "bulk_operations" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "bulk_operations_status_idx" ON "bulk_operations" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "bulk_operations_created_idx" ON "bulk_operations" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "command_journal_at_idx" ON "command_journal" USING btree ("at");--> statement-breakpoint
CREATE INDEX "command_journal_actor_idx" ON "command_journal" USING btree ("actor_id","at");--> statement-breakpoint
CREATE INDEX "command_journal_tool_idx" ON "command_journal" USING btree ("tool","at");