CREATE TABLE `notes` (
	`id` text PRIMARY KEY NOT NULL,
	`body` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `brick_outbox` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`event_id` text NOT NULL,
	`listener` text NOT NULL,
	`name` text NOT NULL,
	`payload` text NOT NULL,
	`trace_id` text,
	`source` text,
	`occurred_at` integer NOT NULL,
	`status` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`available_at` integer NOT NULL,
	`claimed_at` integer,
	`delivered_at` integer
);

--> statement-breakpoint
CREATE UNIQUE INDEX `brick_outbox_id_unique` ON `brick_outbox` (`id`);
--> statement-breakpoint
CREATE INDEX `brick_outbox_due` ON `brick_outbox` (`status`,`available_at`);
--> statement-breakpoint
CREATE INDEX `brick_outbox_event` ON `brick_outbox` (`event_id`);
--> statement-breakpoint
CREATE TABLE `tag_audit_log` (
	`id` text PRIMARY KEY NOT NULL
);

--> statement-breakpoint
CREATE TABLE `tags` (
	`id` text PRIMARY KEY NOT NULL
);
