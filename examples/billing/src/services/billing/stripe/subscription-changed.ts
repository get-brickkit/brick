import { NotFound } from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { database } from "../billing.service";
import { subscriptions } from "../tables/subscriptions.table";
import type { Subscription } from "./stripe-event";

/** Events can arrive out of order. An unknown subscription answers 404, so Stripe sends the event again after the checkout one has landed. */
export const subscriptionChanged = (subscription: Subscription) =>
  Effect.gen(function* () {
    const db = yield* database.Database;
    const [updated] = yield* db
      .update(subscriptions)
      .set({
        status: subscription.status,
        currentPeriodEnd: new Date(
          subscription.items.data[0].current_period_end * 1000,
        ),
      })
      .where(eq(subscriptions.id, subscription.id))
      .returning({ id: subscriptions.id });
    if (!updated)
      return yield* new NotFound({
        message: `Subscription ${subscription.id} is not recorded yet`,
      });
  });
