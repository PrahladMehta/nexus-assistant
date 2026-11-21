CREATE TYPE "public"."reminder_log_event" AS ENUM('created', 'updated', 'rescheduled', 'cancelled', 'delivered', 'delivery_failed', 'skipped_stale', 'completed');--> statement-breakpoint
CREATE TYPE "public"."reminder_status" AS ENUM('scheduled', 'delivered', 'completed', 'cancelled');--> statement-breakpoint
CREATE TABLE "reminder_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reminder_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"event" "reminder_log_event" NOT NULL,
	"occurrence_at" timestamp with time zone,
	"channel" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reminders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"notes" text,
	"due_at" timestamp with time zone NOT NULL,
	"anchor_at" timestamp with time zone NOT NULL,
	"timezone" text NOT NULL,
	"recurrence" jsonb,
	"occurrence_count" integer DEFAULT 0 NOT NULL,
	"status" "reminder_status" DEFAULT 'scheduled' NOT NULL,
	"channels" text[] DEFAULT '{"in_app"}' NOT NULL,
	"last_delivered_at" timestamp with time zone,
	"created_by_run_id" uuid,
	"idempotency_key" text,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "reminder_logs" ADD CONSTRAINT "reminder_logs_reminder_id_reminders_id_fk" FOREIGN KEY ("reminder_id") REFERENCES "public"."reminders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminder_logs" ADD CONSTRAINT "reminder_logs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reminders" ADD CONSTRAINT "reminders_created_by_run_id_agent_runs_id_fk" FOREIGN KEY ("created_by_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reminder_logs_reminder_idx" ON "reminder_logs" USING btree ("reminder_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "reminder_logs_delivered_uq" ON "reminder_logs" USING btree ("reminder_id","occurrence_at","channel") WHERE "reminder_logs"."event" = 'delivered';--> statement-breakpoint
CREATE INDEX "reminders_user_due_idx" ON "reminders" USING btree ("user_id","due_at","id");--> statement-breakpoint
CREATE INDEX "reminders_scheduled_idx" ON "reminders" USING btree ("due_at") WHERE "reminders"."status" = 'scheduled';--> statement-breakpoint
CREATE UNIQUE INDEX "reminders_user_idempotency_uq" ON "reminders" USING btree ("user_id","idempotency_key") WHERE "reminders"."idempotency_key" IS NOT NULL;