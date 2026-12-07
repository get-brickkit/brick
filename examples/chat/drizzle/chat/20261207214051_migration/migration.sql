CREATE TABLE `rooms` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`created_at` integer NOT NULL
);

--> statement-breakpoint
CREATE TABLE `messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`room_id` text NOT NULL,
	`author` text NOT NULL,
	`text` text NOT NULL,
	`posted_at` integer NOT NULL,
	CONSTRAINT `fk_messages_room_id_rooms_id_fk` FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`)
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
CREATE TABLE `brick_schedules` (
	`name` text PRIMARY KEY,
	`spec` text NOT NULL,
	`slot` integer NOT NULL,
	`next_at` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`trigger` text NOT NULL,
	`run_id` text,
	`started_at` integer,
	`lease_until` integer,
	`last_success_at` integer,
	`runs` text NOT NULL
);

--> statement-breakpoint
CREATE INDEX `messages_room_id_idx` ON `messages` (`room_id`,`id`);
--> statement-breakpoint
CREATE INDEX `messages_posted_at_idx` ON `messages` (`posted_at`);
--> statement-breakpoint
CREATE INDEX `brick_outbox_due` ON `brick_outbox` (`status`,`available_at`);
--> statement-breakpoint
CREATE INDEX `brick_outbox_event` ON `brick_outbox` (`event_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `brick_outbox_id_unique` ON `brick_outbox` (`id`);