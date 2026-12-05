CREATE TYPE "public"."llm_key_provider" AS ENUM('anthropic', 'openai', 'gemini');--> statement-breakpoint
CREATE TABLE "user_llm_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" "llm_key_provider" NOT NULL,
	"api_key_enc" "bytea" NOT NULL,
	"key_version" text NOT NULL,
	"key_hint" text NOT NULL,
	"planner_model" text NOT NULL,
	"fast_model" text NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_llm_keys_user_provider_uq" UNIQUE("user_id","provider")
);
--> statement-breakpoint
ALTER TABLE "user_llm_keys" ADD CONSTRAINT "user_llm_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_llm_keys_one_active_uq" ON "user_llm_keys" USING btree ("user_id") WHERE "user_llm_keys"."active";