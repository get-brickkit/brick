import * as Brick from "@brickkit/core";
import { desc, eq } from "drizzle-orm";
import { Schema } from "effect";
import { Actor } from "../../../auth";
import { billing } from "../billing.service";
import { SubscriptionStatus } from "../subscription-status";
import { subscriptions } from "../tables/subscriptions.table";

export const getSubscription = billing.action({
  name: "getSubscription",
  description: "The newest subscription of the signed-in customer.",
  method: "GET",
  input: Schema.Struct({}),
  output: Schema.Struct({
    id: Schema.String,
    plan: Schema.String,
    status: SubscriptionStatus,
    currentPeriodEnd: Schema.Date,
  }),
  rateLimit: { per: "ip", max: 60, windowMs: 60_000 },
  execute: function* ({ ctx }) {
    const actor = yield* Actor;
    const [subscription] = yield* ctx.db
      .select({
        id: subscriptions.id,
        plan: subscriptions.plan,
        status: subscriptions.status,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
      })
      .from(subscriptions)
      .where(eq(subscriptions.customerId, actor.customerId))
      .orderBy(desc(subscriptions.createdAt))
      .limit(1);
    if (!subscription)
      return yield* new Brick.NotFound({
        message: "No subscription for this customer",
      });
    return subscription;
  },
});
