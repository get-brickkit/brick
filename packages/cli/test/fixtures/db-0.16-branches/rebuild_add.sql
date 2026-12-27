PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `__new_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`body` text,
	`old` text,
	`note` text,
	`state` text DEFAULT 'new' NOT NULL
);

--> statement-breakpoint
INSERT INTO `__new_notes`("id", "body", "old", "note", "state") SELECT "id", "body", "old", "note", "state" FROM `notes`;
--> statement-breakpoint
DROP TABLE `notes`;
--> statement-breakpoint
ALTER TABLE `__new_notes` RENAME TO `notes`;
--> statement-breakpoint
PRAGMA foreign_keys=ON;