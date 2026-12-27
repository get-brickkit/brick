PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `__new_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`body` text,
	`up` text GENERATED ALWAYS AS (upper(body)) VIRTUAL
);

--> statement-breakpoint
INSERT INTO `__new_notes`("id", "body", "up") SELECT "id", "body", "up" FROM `notes`;
--> statement-breakpoint
DROP TABLE `notes`;
--> statement-breakpoint
ALTER TABLE `__new_notes` RENAME TO `notes`;
--> statement-breakpoint
PRAGMA foreign_keys=ON;