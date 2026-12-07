import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const bookings = sqliteTable("booking", {
  id: text("id").primaryKey(),
  hostId: text("host_id").notNull(),
  eventTypeId: text("event_type_id").notNull(),
  guestEmail: text("guest_email").notNull(),
  startsAt: integer("starts_at", { mode: "timestamp_ms" }).notNull(),
  endsAt: integer("ends_at", { mode: "timestamp_ms" }).notNull(),
  status: text("status", { enum: ["confirmed", "cancelled"] }).notNull(),
});
