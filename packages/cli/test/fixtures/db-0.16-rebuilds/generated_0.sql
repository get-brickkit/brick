CREATE TABLE `notes` (
	`id` text PRIMARY KEY NOT NULL,
	`body` text NOT NULL,
	`up` text GENERATED ALWAYS AS (upper(body)) VIRTUAL
);
