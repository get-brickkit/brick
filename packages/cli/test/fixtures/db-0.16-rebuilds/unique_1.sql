PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `__new_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`body` text,
	`slug` text NOT NULL
);

--> statement-breakpoint
INSERT INTO `__new_notes`("id", "body", "slug") SELECT "id", "body", "slug" FROM `notes`;
--> statement-breakpoint
DROP TABLE `notes`;
--> statement-breakpoint
ALTER TABLE `__new_notes` RENAME TO `notes`;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
--> statement-breakpoint
CREATE UNIQUE INDEX `notes_slug_unique` ON `notes` (`slug`);