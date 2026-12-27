CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL
);

--> statement-breakpoint
CREATE TABLE `notes` (
	`id` text PRIMARY KEY NOT NULL,
	`body` text NOT NULL
);
