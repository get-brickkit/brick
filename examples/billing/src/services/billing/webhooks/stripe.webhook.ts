import { emitEvent, stripeSignature } from "@brickkit/core";
import { Effect } from "effect";
import { stripeWebhookSecret } from "../../../secrets";
import { billing } from "../billing.service";
import { checkoutCompleted } from "../stripe/checkout-completed";
import { isHandledEvent, StripeEvent } from "../stripe/stripe-event";
import { subscriptionChanged } from "../stripe/subscription-changed";

export const stripe = billing.webhook({
  name: "stripe",
  verify: stripeSignature({ secret: stripeWebhookSecret }),
  input: StripeEvent,
  eventId: ({ input }) => Effect.succeed(input.id),
  execute: function* ({ input }) {
    if (!isHandledEvent(input)) return;
    switch (input.type) {
      case "checkout.session.completed":
        yield* checkoutCompleted(input.data.object);
        break;
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        yield* subscriptionChanged(input.data.object);
        break;
      case "invoice.payment_failed":
        yield* emitEvent(billing.events.paymentFailed, {
          customerId: input.data.object.customer,
          invoiceId: input.data.object.id,
        });
        break;
    }
  },
});
