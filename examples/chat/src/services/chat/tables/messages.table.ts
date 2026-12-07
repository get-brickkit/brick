import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { rooms } from "../resources/room/rooms.table";

export const messages = sqliteTable(
  "messages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    roomId: text("room_id")
      .notNull()
      .references(() => rooms.id),
    author: text("author").notNull(),
    text: text("text").notNull(),
    postedAt: integer("posted_at").notNull(),
  },
  (table) => [
    index("messages_room_id_idx").on(table.roomId, table.id),
    index("messages_posted_at_idx").on(table.postedAt),
  ],
);
