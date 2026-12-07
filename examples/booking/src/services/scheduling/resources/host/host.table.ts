import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const hosts = sqliteTable("host", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull(),
  email: text("email").notNull(),
});
