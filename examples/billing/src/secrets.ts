import { Config, Schema } from "effect";

export const stripeWebhookSecret = Config.schema(
  Schema.Redacted(Schema.String.check(Schema.isStartingWith("whsec_"))),
  "STRIPE_WEBHOOK_SECRET",
);

export const databasePath = Config.String("DATABASE_PATH").pipe(
  Config.withDefault(".data/billing.sqlite"),
);
