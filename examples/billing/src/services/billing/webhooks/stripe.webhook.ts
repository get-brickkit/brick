import * as Brick from "@brickkit/core";
import { Effect } from "effect";
import { webhook, stripeSignature } from "@brickkit/webhooks";
import { stripeWebhookSecret } from "../../../secrets";
import { billing } from "../billing.service";
import { recordSubscription } from "../stripe/record-subscription";
import { isHandledEvent, StripeEvent } from "../stripe/stripe-event";

export const stripe = webhook(billing, {
  name: "stripe",
  verify: stripeSignature({ secret: stripeWebhookSecret }),
  input: StripeEvent,
  eventId: ({ input }) => Effect.succeed(input.id),
  execute: function* ({ input, ctx }) {
    if (!isHandledEvent(input)) return;
    switch (input.type) {
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        yield* recordSubscription(ctx.db, input.data.object, input.created);
        break;
      case "invoice.payment_failed": {
        const { id: invoiceId, customer_email: email } = input.data.object;
        if (email === null) {
          yield* Effect.logWarning(
            `Invoice ${invoiceId} has no customer email, so no dunning email goes out`,
          );
          break;
        }
        yield* Brick.emitEvent(billing.events.paymentFailed, {
          eventId: input.id,
          invoiceId,
          email,
        });
        break;
      }
    }
  },
});
