CREATE TABLE `host` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`email` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `eventType` (
	`id` text PRIMARY KEY,
	`host_id` text NOT NULL,
	`title` text NOT NULL,
	`duration_minutes` integer NOT NULL,
	CONSTRAINT `fk_eventType_host_id_host_id_fk` FOREIGN KEY (`host_id`) REFERENCES `host`(`id`)
);

--> statement-breakpoint
CREATE TABLE `booking` (
	`id` text PRIMARY KEY,
	`host_id` text NOT NULL,
	`event_type_id` text NOT NULL,
	`guest_email` text NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`status` text NOT NULL,
	CONSTRAINT `fk_booking_host_id_host_id_fk` FOREIGN KEY (`host_id`) REFERENCES `host`(`id`),
	CONSTRAINT `fk_booking_event_type_id_eventType_id_fk` FOREIGN KEY (`event_type_id`) REFERENCES `eventType`(`id`)
);

--> statement-breakpoint
CREATE TABLE `auditLine` (
	`id` text PRIMARY KEY,
	`line` text NOT NULL
);

--> statement-breakpoint
CREATE TABLE `brick_outbox` (
	`seq` integer PRIMARY KEY AUTOINCREMENT,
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
CREATE INDEX `booking_host_starts_at` ON `booking` (`host_id`,`starts_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `booking_host_confirmed_start` ON `booking` (`host_id`,`starts_at`) WHERE "booking"."status" = 'confirmed';
--> statement-breakpoint
CREATE INDEX `brick_outbox_due` ON `brick_outbox` (`status`,`available_at`);
--> statement-breakpoint
CREATE INDEX `brick_outbox_event` ON `brick_outbox` (`event_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `brick_outbox_id_unique` ON `brick_outbox` (`id`);