import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const auditLines = sqliteTable("auditLine", {
  id: text("id").primaryKey(),
  line: text("line").notNull(),
});
