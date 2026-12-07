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
