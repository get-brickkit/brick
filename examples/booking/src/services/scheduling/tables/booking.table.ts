import { sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { eventTypes } from "../resources/event-type/event-type.table";
import { hosts } from "../resources/host/host.table";

export const bookings = sqliteTable(
  "booking",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id")
      .notNull()
      .references(() => hosts.id),
    eventTypeId: text("event_type_id")
      .notNull()
      .references(() => eventTypes.id),
    guestEmail: text("guest_email").notNull(),
    startsAt: integer("starts_at", { mode: "timestamp_ms" }).notNull(),
    endsAt: integer("ends_at", { mode: "timestamp_ms" }).notNull(),
    status: text("status", { enum: ["confirmed", "cancelled"] }).notNull(),
  },
  (table) => [
    index("booking_host_starts_at").on(table.hostId, table.startsAt),
    uniqueIndex("booking_host_confirmed_start")
      .on(table.hostId, table.startsAt)
      .where(sql`${table.status} = 'confirmed'`),
  ],
);
