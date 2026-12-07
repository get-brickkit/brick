import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const eventTypes = sqliteTable("eventType", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  hostId: text("host_id").notNull(),
  title: text("title").notNull(),
  durationMinutes: integer("duration_minutes").notNull(),
});
