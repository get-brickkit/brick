import { Schema } from "effect";

export const subscriptionStatuses = [
  "incomplete",
  "incomplete_expired",
  "trialing",
  "active",
  "past_due",
  "canceled",
  "unpaid",
  "paused",
] as const;

export const SubscriptionStatus = Schema.Literals(subscriptionStatuses);

/** A subscription in one of these statuses never comes back. */
export const finalStatuses: (typeof SubscriptionStatus.Type)[] = [
  "canceled",
  "incomplete_expired",
];
