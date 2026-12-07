import { Schema } from "effect";
import { SubscriptionStatus } from "../subscription-status";

const Subscription = Schema.Struct({
  id: Schema.String,
  customer: Schema.String,
  status: SubscriptionStatus,
  created: Schema.Number,
  items: Schema.Struct({
    data: Schema.NonEmptyArray(
      Schema.Struct({
        current_period_end: Schema.Number,
        price: Schema.Struct({
          id: Schema.String,
          lookup_key: Schema.NullOr(Schema.String),
        }),
      }),
    ),
  }),
});

const Invoice = Schema.Struct({
  id: Schema.String,
  customer_email: Schema.NullOr(Schema.String),
});

const HandledEvent = Schema.Union([
  Schema.Struct({
    id: Schema.String,
    created: Schema.Number,
    type: Schema.Literals([
      "customer.subscription.created",
      "customer.subscription.updated",
      "customer.subscription.deleted",
    ]),
    data: Schema.Struct({ object: Subscription }),
  }),
  Schema.Struct({
    id: Schema.String,
    created: Schema.Number,
    type: Schema.Literal("invoice.payment_failed"),
    data: Schema.Struct({ object: Invoice }),
  }),
]);

/** Any other event type is acknowledged, so Stripe does not retry what the app ignores. */
const IgnoredEvent = Schema.Struct({
  id: Schema.String,
  type: Schema.String.check(
    Schema.makeFilter(
      (type) =>
        !HandledEvent.members.some((member) =>
          Schema.is(member.fields.type)(type),
        ),
    ),
  ),
});

export const StripeEvent = Schema.Union([HandledEvent, IgnoredEvent]);
export const isHandledEvent = Schema.is(HandledEvent);

export type Subscription = typeof Subscription.Type;
