import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { hosts } from "../host/host.table";

export const eventTypes = sqliteTable("eventType", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  hostId: text("host_id")
    .notNull()
    .references(() => hosts.id),
  title: text("title").notNull(),
  durationMinutes: integer("duration_minutes").notNull(),
});
