CREATE TABLE "messenger_channel_state" (
	"channel" text PRIMARY KEY NOT NULL,
	"bot_username" text,
	"webhook_url" text,
	"connected_at" timestamp with time zone,
	"connected_by" text,
	"last_check_at" timestamp with time zone,
	"last_error_code" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messenger_channel_state_channel_chk" CHECK ("messenger_channel_state"."channel" in ('telegram', 'whatsapp')),
	CONSTRAINT "messenger_channel_state_username_chk" CHECK ("messenger_channel_state"."bot_username" is null or "messenger_channel_state"."bot_username" ~ '^[A-Za-z0-9_]{5,64}$'),
	CONSTRAINT "messenger_channel_state_error_chk" CHECK ("messenger_channel_state"."last_error_code" ~ '^[a-z][A-Za-z0-9_.]{0,79}$')
);
--> statement-breakpoint
CREATE TABLE "messenger_confirmations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"link_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"action" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"payload_sha256" char(64) NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"message_id" integer,
	"result_code" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "messenger_confirmations_action_chk" CHECK ("messenger_confirmations"."action" ~ '^[a-z][a-z0-9_.]{0,63}$'),
	CONSTRAINT "messenger_confirmations_status_chk" CHECK ("messenger_confirmations"."status" in ('pending', 'executing', 'done', 'failed', 'cancelled', 'expired')),
	CONSTRAINT "messenger_confirmations_sha_chk" CHECK ("messenger_confirmations"."payload_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "messenger_confirmations_expires_chk" CHECK ("messenger_confirmations"."expires_at" > "messenger_confirmations"."created_at"),
	CONSTRAINT "messenger_confirmations_finished_chk" CHECK (("messenger_confirmations"."status" in ('done', 'failed', 'cancelled', 'expired')) = ("messenger_confirmations"."finished_at" is not null)),
	CONSTRAINT "messenger_confirmations_result_chk" CHECK ("messenger_confirmations"."result_code" ~ '^[a-z][A-Za-z0-9_.]{0,79}$'),
	CONSTRAINT "messenger_confirmations_version_chk" CHECK ("messenger_confirmations"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "messenger_cursors" (
	"source" text PRIMARY KEY NOT NULL,
	"cursor_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messenger_cursors_source_chk" CHECK ("messenger_cursors"."source" in ('orders', 'issues', 'shipments', 'delays', 'returns', 'stock_alerts', 'production', 'refunds', 'system'))
);
--> statement-breakpoint
CREATE TABLE "messenger_journal" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"channel" text NOT NULL,
	"update_id" bigint,
	"address_sha256" char(64),
	"link_id" uuid,
	"actor_id" text,
	"actor_role" text,
	"kind" text NOT NULL,
	"action" text DEFAULT 'none' NOT NULL,
	"outcome" text NOT NULL,
	"target_type" text,
	"target_id" uuid,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "messenger_journal_channel_chk" CHECK ("messenger_journal"."channel" in ('telegram', 'whatsapp')),
	CONSTRAINT "messenger_journal_address_chk" CHECK ("messenger_journal"."address_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "messenger_journal_actor_role_chk" CHECK ("messenger_journal"."actor_role" is null or "messenger_journal"."actor_role" in ('owner', 'staff')),
	CONSTRAINT "messenger_journal_actor_chk" CHECK (("messenger_journal"."actor_id" is null) = ("messenger_journal"."actor_role" is null)),
	CONSTRAINT "messenger_journal_kind_chk" CHECK ("messenger_journal"."kind" in ('start', 'command', 'text', 'callback', 'voice', 'document', 'other', 'job', 'notification')),
	CONSTRAINT "messenger_journal_action_chk" CHECK ("messenger_journal"."action" ~ '^[a-z][a-z0-9_.]{0,63}$'),
	CONSTRAINT "messenger_journal_outcome_chk" CHECK ("messenger_journal"."outcome" in ('ok', 'refused', 'forbidden', 'not_linked', 'invalid', 'not_found', 'rate_limited', 'confirmation_required', 'confirmed', 'cancelled', 'expired', 'duplicate', 'ignored', 'error')),
	CONSTRAINT "messenger_journal_target_chk" CHECK (("messenger_journal"."target_type" is null) = ("messenger_journal"."target_id" is null) and ("messenger_journal"."target_type" is null or "messenger_journal"."target_type" in ('order', 'shipment', 'bulk_operation', 'production_batch', 'stock_item', 'material', 'confirmation', 'link', 'report', 'outbox'))),
	CONSTRAINT "messenger_journal_duration_chk" CHECK ("messenger_journal"."duration_ms" >= 0)
);
--> statement-breakpoint
CREATE TABLE "messenger_link_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel" text NOT NULL,
	"actor_id" text NOT NULL,
	"actor_role" text NOT NULL,
	"code_sha256" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"link_id" uuid,
	CONSTRAINT "messenger_link_codes_channel_chk" CHECK ("messenger_link_codes"."channel" in ('telegram', 'whatsapp')),
	CONSTRAINT "messenger_link_codes_actor_role_chk" CHECK ("messenger_link_codes"."actor_role" in ('owner', 'staff')),
	CONSTRAINT "messenger_link_codes_actor_id_chk" CHECK ("messenger_link_codes"."actor_id" ~ '^(shopify:[A-Za-z0-9_-]{1,64}|demo-owner|demo-staff)$'),
	CONSTRAINT "messenger_link_codes_sha_chk" CHECK ("messenger_link_codes"."code_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "messenger_link_codes_expires_chk" CHECK ("messenger_link_codes"."expires_at" > "messenger_link_codes"."created_at"),
	CONSTRAINT "messenger_link_codes_used_chk" CHECK (not ("messenger_link_codes"."used_at" is not null and "messenger_link_codes"."revoked_at" is not null)),
	CONSTRAINT "messenger_link_codes_link_chk" CHECK (("messenger_link_codes"."used_at" is null) or ("messenger_link_codes"."link_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "messenger_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel" text NOT NULL,
	"actor_id" text NOT NULL,
	"actor_role" text NOT NULL,
	"address" text NOT NULL,
	"label" text,
	"locale" text DEFAULT 'uk' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"notification_prefs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"daily_report_time" text DEFAULT '21:00' NOT NULL,
	"daily_report_day" text DEFAULT 'today' NOT NULL,
	"last_daily_report_on" date,
	"state" jsonb,
	"state_expires_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone,
	"disabled_at" timestamp with time zone,
	"disabled_by" text,
	"unlinked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messenger_links_channel_chk" CHECK ("messenger_links"."channel" in ('telegram', 'whatsapp')),
	CONSTRAINT "messenger_links_actor_role_chk" CHECK ("messenger_links"."actor_role" in ('owner', 'staff')),
	CONSTRAINT "messenger_links_actor_id_chk" CHECK ("messenger_links"."actor_id" ~ '^(shopify:[A-Za-z0-9_-]{1,64}|demo-owner|demo-staff)$'),
	CONSTRAINT "messenger_links_address_chk" CHECK ("messenger_links"."address" ~ '^(-?[0-9]{1,20}|sim-[a-z0-9-]{1,40})$'),
	CONSTRAINT "messenger_links_label_chk" CHECK ("messenger_links"."label" is null or char_length("messenger_links"."label") between 1 and 64),
	CONSTRAINT "messenger_links_locale_chk" CHECK ("messenger_links"."locale" in ('uk', 'en')),
	CONSTRAINT "messenger_links_status_chk" CHECK ("messenger_links"."status" in ('active', 'disabled', 'unlinked')),
	CONSTRAINT "messenger_links_report_time_chk" CHECK ("messenger_links"."daily_report_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
	CONSTRAINT "messenger_links_report_day_chk" CHECK ("messenger_links"."daily_report_day" in ('today', 'yesterday')),
	CONSTRAINT "messenger_links_disabled_chk" CHECK (("messenger_links"."status" = 'disabled') = ("messenger_links"."disabled_at" is not null)),
	CONSTRAINT "messenger_links_unlinked_chk" CHECK (("messenger_links"."status" = 'unlinked') = ("messenger_links"."unlinked_at" is not null)),
	CONSTRAINT "messenger_links_state_chk" CHECK (("messenger_links"."state" is null) = ("messenger_links"."state_expires_at" is null)),
	CONSTRAINT "messenger_links_version_chk" CHECK ("messenger_links"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "messenger_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel" text NOT NULL,
	"link_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"error_code" text,
	CONSTRAINT "messenger_outbox_channel_chk" CHECK ("messenger_outbox"."channel" in ('telegram', 'whatsapp')),
	CONSTRAINT "messenger_outbox_kind_chk" CHECK ("messenger_outbox"."kind" in ('new_order', 'address_problem', 'waybill_error', 'delivery_delay', 'parcel_returned', 'low_stock', 'production_ready', 'refund', 'daily_finance_report', 'system_error', 'action_result', 'link_event')),
	CONSTRAINT "messenger_outbox_dedupe_chk" CHECK (char_length("messenger_outbox"."dedupe_key") between 1 and 200),
	CONSTRAINT "messenger_outbox_status_chk" CHECK ("messenger_outbox"."status" in ('pending', 'sent', 'failed', 'skipped')),
	CONSTRAINT "messenger_outbox_attempts_chk" CHECK ("messenger_outbox"."attempts" >= 0),
	CONSTRAINT "messenger_outbox_sent_chk" CHECK (("messenger_outbox"."status" = 'sent') = ("messenger_outbox"."sent_at" is not null)),
	CONSTRAINT "messenger_outbox_error_chk" CHECK ("messenger_outbox"."error_code" ~ '^[a-z][A-Za-z0-9_.]{0,79}$')
);
--> statement-breakpoint
CREATE TABLE "messenger_sim_messages" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"address" text NOT NULL,
	"direction" text NOT NULL,
	"message_id" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "messenger_sim_messages_address_chk" CHECK ("messenger_sim_messages"."address" ~ '^sim-[a-z0-9-]{1,40}$'),
	CONSTRAINT "messenger_sim_messages_direction_chk" CHECK ("messenger_sim_messages"."direction" in ('in', 'out')),
	CONSTRAINT "messenger_sim_messages_msg_chk" CHECK ("messenger_sim_messages"."message_id" >= 1)
);
--> statement-breakpoint
ALTER TABLE "messenger_confirmations" ADD CONSTRAINT "messenger_confirmations_link_id_messenger_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."messenger_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messenger_journal" ADD CONSTRAINT "messenger_journal_link_id_messenger_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."messenger_links"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messenger_link_codes" ADD CONSTRAINT "messenger_link_codes_link_id_messenger_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."messenger_links"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messenger_outbox" ADD CONSTRAINT "messenger_outbox_link_id_messenger_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."messenger_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "messenger_confirmations_link_idx" ON "messenger_confirmations" USING btree ("link_id","status");--> statement-breakpoint
CREATE INDEX "messenger_confirmations_expires_idx" ON "messenger_confirmations" USING btree ("status","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_journal_update_uq" ON "messenger_journal" USING btree ("channel","update_id") WHERE "messenger_journal"."update_id" is not null;--> statement-breakpoint
CREATE INDEX "messenger_journal_at_idx" ON "messenger_journal" USING btree ("at");--> statement-breakpoint
CREATE INDEX "messenger_journal_address_idx" ON "messenger_journal" USING btree ("address_sha256","at");--> statement-breakpoint
CREATE INDEX "messenger_journal_link_idx" ON "messenger_journal" USING btree ("link_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_link_codes_sha_uq" ON "messenger_link_codes" USING btree ("code_sha256");--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_link_codes_one_open_uq" ON "messenger_link_codes" USING btree ("channel","actor_id") WHERE "messenger_link_codes"."used_at" is null and "messenger_link_codes"."revoked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_links_active_address_uq" ON "messenger_links" USING btree ("channel","address") WHERE "messenger_links"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_links_active_actor_uq" ON "messenger_links" USING btree ("channel","actor_id") WHERE "messenger_links"."status" = 'active';--> statement-breakpoint
CREATE INDEX "messenger_links_status_idx" ON "messenger_links" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_outbox_dedupe_uq" ON "messenger_outbox" USING btree ("link_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "messenger_outbox_pending_idx" ON "messenger_outbox" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "messenger_outbox_created_idx" ON "messenger_outbox" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_sim_messages_msg_uq" ON "messenger_sim_messages" USING btree ("address","message_id");--> statement-breakpoint
CREATE INDEX "messenger_sim_messages_address_idx" ON "messenger_sim_messages" USING btree ("address","id");