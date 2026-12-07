import { Schema } from "effect";
import { SubscriptionStatus } from "../subscription-status";

const CheckoutSession = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("subscription"),
    customer: Schema.String,
    customer_details: Schema.Struct({ email: Schema.String }),
    subscription: Schema.String,
    payment_status: Schema.String,
    metadata: Schema.Struct({ plan: Schema.String }),
  }),
  Schema.Struct({ mode: Schema.Literals(["payment", "setup"]) }),
]);

const Subscription = Schema.Struct({
  id: Schema.String,
  status: SubscriptionStatus,
  items: Schema.Struct({
    data: Schema.NonEmptyArray(
      Schema.Struct({ current_period_end: Schema.Number }),
    ),
  }),
});

const Invoice = Schema.Struct({
  id: Schema.String,
  customer: Schema.String,
});

const HandledEvent = Schema.Union([
  Schema.Struct({
    id: Schema.String,
    type: Schema.Literal("checkout.session.completed"),
    data: Schema.Struct({ object: CheckoutSession }),
  }),
  Schema.Struct({
    id: Schema.String,
    type: Schema.Literals([
      "customer.subscription.updated",
      "customer.subscription.deleted",
    ]),
    data: Schema.Struct({ object: Subscription }),
  }),
  Schema.Struct({
    id: Schema.String,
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

export type CheckoutSession = typeof CheckoutSession.Type;
export type Subscription = typeof Subscription.Type;
export type Invoice = typeof Invoice.Type;
