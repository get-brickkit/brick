import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { subscriptionStatuses } from "../subscription-status";
import { customers } from "./customers.table";

export const subscriptions = sqliteTable("subscriptions", {
  id: text("id").primaryKey(),
  customerId: text("customer_id")
    .notNull()
    .references(() => customers.id),
  plan: text("plan").notNull(),
  status: text("status", { enum: subscriptionStatuses }).notNull(),
  currentPeriodEnd: integer("current_period_end", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
