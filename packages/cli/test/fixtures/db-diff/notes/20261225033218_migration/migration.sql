CREATE TABLE "notes" (
	"id" text PRIMARY KEY,
	"body" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brick_outbox" (
	"seq" bigserial PRIMARY KEY,
	"id" text NOT NULL CONSTRAINT "brick_outbox_id_unique" UNIQUE,
	"event_id" text NOT NULL,
	"listener" text NOT NULL,
	"name" text NOT NULL,
	"payload" jsonb NOT NULL,
	"trace_id" text,
	"source" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"available_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "tag_audit_log" (
	"id" text PRIMARY KEY
);
--> statement-breakpoint
CREATE TABLE "tags" (
	"id" text PRIMARY KEY
);
--> statement-breakpoint
CREATE INDEX "brick_outbox_due" ON "brick_outbox" ("status","available_at");--> statement-breakpoint
CREATE INDEX "brick_outbox_event" ON "brick_outbox" ("event_id");