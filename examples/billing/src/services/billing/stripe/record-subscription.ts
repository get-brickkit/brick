import { and, lte, notInArray } from "drizzle-orm";
import { Effect } from "effect";
import type { database } from "../billing.service";
import { finalStatuses } from "../subscription-status";
import { subscriptions } from "../tables/subscriptions.table";
import type { Subscription } from "./stripe-event";

const fromSeconds = (seconds: number) => new Date(seconds * 1000);

/**
 * Stripe does not deliver events in order, and a late one must not undo a newer one:
 * the row changes only when the event is at least as new as the last one applied,
 * and a subscription that ended stays ended. A stale event is a success, so Stripe stops retrying it.
 */
export const recordSubscription = (
  db: typeof database.Database.Service,
  subscription: Subscription,
  eventCreated: number,
) => {
  const [item] = subscription.items.data;
  const row = {
    customerId: subscription.customer,
    plan: item.price.lookup_key ?? item.price.id,
    status: subscription.status,
    currentPeriodEnd: fromSeconds(item.current_period_end),
    lastEventAt: fromSeconds(eventCreated),
  };
  return db
    .insert(subscriptions)
    .values({
      id: subscription.id,
      createdAt: fromSeconds(subscription.created),
      ...row,
    })
    .onConflictDoUpdate({
      target: subscriptions.id,
      set: row,
      setWhere: and(
        lte(subscriptions.lastEventAt, row.lastEventAt),
        notInArray(subscriptions.status, finalStatuses),
      ),
    })
    .pipe(Effect.asVoid);
};
