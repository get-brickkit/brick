import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { subscriptionStatuses } from "../subscription-status";

export const subscriptions = sqliteTable("subscriptions", {
  id: text("id").primaryKey(),
  customerId: text("customer_id").notNull(),
  plan: text("plan").notNull(),
  status: text("status", { enum: subscriptionStatuses }).notNull(),
  currentPeriodEnd: integer("current_period_end", {
    mode: "timestamp_ms",
  }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  lastEventAt: integer("last_event_at", { mode: "timestamp" }).notNull(),
});
