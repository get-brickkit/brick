import { runInTransaction } from "@brickkit/core";
import { Effect } from "effect";
import { database } from "../billing.service";
import { customers } from "../tables/customers.table";
import { subscriptions } from "../tables/subscriptions.table";
import type { CheckoutSession } from "./stripe-event";

/** A one-time payment has no subscription to record. Stripe sends no billing period with a Checkout session: `customer.subscription.updated` fills it in. */
export const checkoutCompleted = (session: CheckoutSession) =>
  Effect.gen(function* () {
    if (session.mode !== "subscription") return;
    const db = yield* database.Database;
    yield* runInTransaction(db, (tx) =>
      Effect.gen(function* () {
        const email = session.customer_details.email;
        yield* tx
          .insert(customers)
          .values({ id: session.customer, email })
          .onConflictDoUpdate({ target: customers.id, set: { email } });
        yield* tx
          .insert(subscriptions)
          .values({
            id: session.subscription,
            customerId: session.customer,
            plan: session.metadata.plan,
            status: session.payment_status === "paid" ? "active" : "incomplete",
          })
          .onConflictDoNothing();
      }),
    );
  });
