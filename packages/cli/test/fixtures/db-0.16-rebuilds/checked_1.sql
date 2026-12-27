PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `__new_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`body` text,
	`price` integer NOT NULL,
	CONSTRAINT "price_positive" CHECK(price > 0)
);

--> statement-breakpoint
INSERT INTO `__new_notes`("id", "body", "price") SELECT "id", "body", "price" FROM `notes`;
--> statement-breakpoint
DROP TABLE `notes`;
--> statement-breakpoint
ALTER TABLE `__new_notes` RENAME TO `notes`;
--> statement-breakpoint
PRAGMA foreign_keys=ON;