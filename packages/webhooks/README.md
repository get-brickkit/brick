# @brickkit/webhooks

Webhooks for a [Brick](https://www.brickkit.dev) app: a route a provider calls. The raw body is verified before anything else runs, and a delivery sent twice runs once.

```sh
bun add @brickkit/webhooks
```

```ts
import * as Brick from "@brickkit/core";
import { stripeSignature, webhook } from "@brickkit/webhooks";
import { Config, Effect, Schema } from "effect";

export const billing = Brick.Service("billing");

export const stripe = webhook(billing, {
  name: "stripe",
  verify: stripeSignature({
    secret: Config.Redacted("STRIPE_WEBHOOK_SECRET"),
  }),
  input: Schema.Struct({ id: Schema.String, type: Schema.String }),
  eventId: ({ input }) => Effect.succeed(input.id),
  execute: ({ input }) => Effect.log(input.type),
});
```

It is served at `POST /api/billing/stripe` by `Brick.App({ services: [billing] })`. The app needs a key-value storage, which remembers the handled events.
