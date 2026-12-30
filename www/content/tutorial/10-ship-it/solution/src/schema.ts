import * as Brick from "@brickkit/core";
import { scheduleTable } from "@brickkit/schedules";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const notes = sqliteTable("notes", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  title: text("title").notNull(),
  body: text("body").notNull(),
  ownerId: text("owner_id").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// What the listener writes, so you can see it ran.
export const activity = sqliteTable("activity", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  message: text("message").notNull(),
});

// Brick records events here, in the same transaction as the write.
export const outbox = Brick.outboxTable("sqlite");

// Brick keeps the state of each schedule here: when it is next due, and its last runs.
export const schedules = scheduleTable("sqlite");
