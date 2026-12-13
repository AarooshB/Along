CREATE TYPE "public"."autonomy_action" AS ENUM('time_off', 'coverage', 'swap', 'late', 'escalation', 'ticket_reassign');--> statement-breakpoint
CREATE TYPE "public"."ticket_category" AS ENUM('supplies', 'equipment', 'facilities', 'student_family', 'admin', 'other');--> statement-breakpoint
CREATE TYPE "public"."ticket_event_type" AS ENUM('created', 'notified', 'linked_report', 'reminded', 'held_for_digest', 'snoozed', 'woke', 'status_changed', 'reassign_requested', 'reassigned', 'escalated', 'priority_changed', 'note_added', 'closed');--> statement-breakpoint
CREATE TYPE "public"."ticket_priority" AS ENUM('urgent', 'high', 'normal', 'low');--> statement-breakpoint
CREATE TYPE "public"."ticket_status" AS ENUM('open', 'acknowledged', 'in_progress', 'snoozed', 'blocked', 'done', 'cancelled', 'merged');--> statement-breakpoint
ALTER TYPE "public"."outbound_purpose" ADD VALUE 'ticket_notice';--> statement-breakpoint
ALTER TYPE "public"."outbound_purpose" ADD VALUE 'ticket_reminder';--> statement-breakpoint
ALTER TYPE "public"."outbound_purpose" ADD VALUE 'ticket_escalation';--> statement-breakpoint
ALTER TYPE "public"."outbound_purpose" ADD VALUE 'ticket_digest';--> statement-breakpoint
ALTER TYPE "public"."outbound_purpose" ADD VALUE 'ticket_update';--> statement-breakpoint
ALTER TYPE "public"."prompt_kind" ADD VALUE 'ticket_followup';--> statement-breakpoint
ALTER TYPE "public"."prompt_kind" ADD VALUE 'ticket_note';--> statement-breakpoint
ALTER TYPE "public"."prompt_kind" ADD VALUE 'ticket_reassign_approval';--> statement-breakpoint
CREATE TABLE "ticket_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"ticket_id" uuid NOT NULL,
	"type" "ticket_event_type" NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" uuid,
	"actor_reason" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ticket_reminder_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"priority" "ticket_priority" NOT NULL,
	"notify_on_create" boolean NOT NULL,
	"reping_minutes" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"repeat_business_minutes" integer,
	"escalate_after_minutes" integer,
	"escalate_after_business_minutes" integer,
	"due_date_reminder" boolean DEFAULT false NOT NULL,
	"digest_weekly_after_days" integer,
	"counts_toward_cap" boolean DEFAULT true NOT NULL,
	"break_quiet_hours" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_reminder_policies_tenant_priority_uq" UNIQUE("tenant_id","priority")
);
--> statement-breakpoint
CREATE TABLE "ticket_routing_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"category" "ticket_category" NOT NULL,
	"assignee_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_routing_rules_tenant_category_uq" UNIQUE("tenant_id","category")
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"details" text DEFAULT '' NOT NULL,
	"location" text,
	"category" "ticket_category" NOT NULL,
	"priority" "ticket_priority" NOT NULL,
	"status" "ticket_status" DEFAULT 'open' NOT NULL,
	"created_by" uuid NOT NULL,
	"assignee_id" uuid,
	"source_message_id" uuid,
	"due_at" timestamp with time zone,
	"snoozed_until" timestamp with time zone,
	"reminder_count" integer DEFAULT 0 NOT NULL,
	"last_reminded_at" timestamp with time zone,
	"resolved_by" uuid,
	"resolution_note" text,
	"merged_into_ticket_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"timer_at" timestamp with time zone,
	"reminder_anchor_at" timestamp with time zone NOT NULL,
	"reminder_step" integer DEFAULT 0 NOT NULL,
	"escalated_at" timestamp with time zone,
	"due_reminded_at" timestamp with time zone,
	"held_for_digest_at" timestamp with time zone,
	"last_digest_mention_at" timestamp with time zone,
	"snooze_resume_status" "ticket_status",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tickets_tenant_number_uq" UNIQUE("tenant_id","number"),
	CONSTRAINT "tickets_tenant_id_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "tickets_number_positive" CHECK ("tickets"."number" > 0)
);
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_tenant_id_id_unique" UNIQUE("tenant_id","id");
ALTER TABLE "autonomy_rules" ALTER COLUMN "action_type" SET DATA TYPE "public"."autonomy_action" USING "action_type"::text::"public"."autonomy_action";--> statement-breakpoint
ALTER TABLE "pending_prompts" ADD COLUMN "ticket_id" uuid;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "opens_at" time DEFAULT '09:00' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "closes_at" time DEFAULT '18:00' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "business_days" smallint[] DEFAULT '{1,2,3,4,5}'::smallint[] NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "locations" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "ticket_ping_cap" integer DEFAULT 6 NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "next_ticket_number" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ticket_events" ADD CONSTRAINT "ticket_events_tenant_id_ticket_id_tickets_tenant_id_id_fk" FOREIGN KEY ("tenant_id","ticket_id") REFERENCES "public"."tickets"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_reminder_policies" ADD CONSTRAINT "ticket_reminder_policies_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_routing_rules" ADD CONSTRAINT "ticket_routing_rules_tenant_id_assignee_id_users_tenant_id_id_fk" FOREIGN KEY ("tenant_id","assignee_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_tenant_id_created_by_users_tenant_id_id_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_tenant_id_assignee_id_users_tenant_id_id_fk" FOREIGN KEY ("tenant_id","assignee_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_tenant_id_resolved_by_users_tenant_id_id_fk" FOREIGN KEY ("tenant_id","resolved_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_tenant_id_source_message_id_messages_tenant_id_id_fk" FOREIGN KEY ("tenant_id","source_message_id") REFERENCES "public"."messages"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_tenant_id_merged_into_ticket_id_tickets_tenant_id_id_fk" FOREIGN KEY ("tenant_id","merged_into_ticket_id") REFERENCES "public"."tickets"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ticket_events_ticket_idx" ON "ticket_events" USING btree ("tenant_id","ticket_id","id");--> statement-breakpoint
CREATE INDEX "ticket_events_type_idx" ON "ticket_events" USING btree ("tenant_id","type","created_at");--> statement-breakpoint
CREATE INDEX "tickets_status_idx" ON "tickets" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "tickets_assignee_idx" ON "tickets" USING btree ("tenant_id","assignee_id");--> statement-breakpoint
CREATE INDEX "tickets_timer_idx" ON "tickets" USING btree ("tenant_id","timer_at") WHERE timer_at is not null;--> statement-breakpoint
ALTER TABLE "pending_prompts" ADD CONSTRAINT "pending_prompts_tenant_id_ticket_id_tickets_tenant_id_id_fk" FOREIGN KEY ("tenant_id","ticket_id") REFERENCES "public"."tickets"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pending_prompts_ticket_idx" ON "pending_prompts" USING btree ("tenant_id","ticket_id") WHERE status = 'open' and ticket_id is not null;--> statement-breakpoint