import { scheduleTable } from "@brickkit/core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const monitors = sqliteTable("monitors", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull(),
  url: text("url").notNull(),
});

export const checks = sqliteTable("checks", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  monitorId: text("monitor_id").notNull(),
  ok: integer("ok", { mode: "boolean" }).notNull(),
  status: integer("status"),
  latencyMs: integer("latency_ms"),
  error: text("error"),
  checkedAt: integer("checked_at").notNull(),
});

export const schedules = scheduleTable("sqlite");
