import { defineSecret } from "@brickkit/core";

export const stripeWebhookSecret = defineSecret(
  "STRIPE_WEBHOOK_SECRET",
).validate((secret) => secret.startsWith("whsec_") || "must start with whsec_");

export const databasePath = defineSecret("DATABASE_PATH").default(
  ".data/billing.sqlite",
);
