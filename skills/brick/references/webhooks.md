# Webhooks

Docs: `https://www.brickkit.dev/docs/webhooks.md`, `/docs/guides/verify-stripe-webhooks.md`

Webhooks are a package of their own: `bun add @brickkit/core @brickkit/webhooks`, with the same version for every `@brickkit` package. `webhook(service, { ... })` and the verifiers come from it. `Brick.isWebhook` is in `@brickkit/core`.

```ts title="src/billing.ts"
import * as Brick from "@brickkit/core";
import { stripeSignature, webhook } from "@brickkit/webhooks";
import { Config, Effect, Schema } from "effect";

const billing = Brick.Service("billing");

// POST /api/billing/stripe
webhook(billing, {
  name: "stripe",
  verify: stripeSignature({
    secret: Config.Redacted("STRIPE_WEBHOOK_SECRET"),
  }),
  input: Schema.Struct({
    id: Schema.String,
    type: Schema.String,
    data: Schema.Struct({ object: Schema.Unknown }),
  }),
  eventId: ({ input }) => Effect.succeed(input.id),
  execute: function* ({ input }) {
    yield* Effect.log(`Stripe event ${input.id}: ${input.type}`);
  },
});

export default Brick.App({
  services: [billing],
  // Remembers handled events. Use redis() with more than one process.
  storage: Brick.Storage({ driver: Brick.memory() }),
});
```

- `verify` checks the raw body before anything else runs. A bad signature answers 401.
- The verifiers are `stripeSignature`, `standardWebhooks`, `hmacSignature` and `twilioSignature`. A `verify` of your own may be a generator that uses the app's services.
- Brick drops a repeated event by its `eventId`. `standardWebhooks` reads the id from its header, and the others need `eventId`. `replay: false` turns the check off.
- Repeat checks and rate limits need a `storage`: see `rate-limits.md`.
- A webhook skips the middleware and takes no `guard`. To run a guarded action, provide a system actor: see `auth.md`.
- `execute` also gets `rawBody`, the bytes that `verify` checked.
- `stripeSignature` and `standardWebhooks` refuse a timestamp more than 5 minutes off. They read the Effect `Clock`, so `TestClock.adjust` expires a delivery in a test.

## The path

- `path` is relative to `/api/<service>`.
- `absolutePath: "/webhooks/stripe"` serves exactly that path. In `"/hooks/:tenant"`, read `params.tenant`. The two options do not combine.
- An absolute path has no empty segment and no trailing `/`. It is not under `/_brick`, `/_health`, the docs or the OpenAPI path. A collision throws at startup.

## The secret

- A secret is a string, a `Redacted`, an Effect `Config`, a list of these, or a function that looks it up. A list accepts any of its secrets, for a rotation.
- The function is for a secret per tenant. It gets the request (`rawBody`, `headers`, `url`, `method`, `params`), and returns an Effect of the secret, a list or `undefined`. It may be a generator that uses the app's services.
- A lookup that finds none answers the same 401 as a bad signature.
- A lookup that fails or dies answers 503, so the provider retries. The log and the trace name only the class of the error.
- The lookup runs before the signature check and before `rateLimit`. Keep it to one cheap read.

## Sign a delivery in a test

```ts title="src/hooks.test.ts"
import * as Brick from "@brickkit/core";
import { TestApp } from "@brickkit/core/testing";
import { standardWebhooks, webhook } from "@brickkit/webhooks";
import { expect, it } from "bun:test";
import { Clock, Effect, Schema } from "effect";
import { createHmac } from "node:crypto";

const key = Buffer.from("test key");
const hooks = Brick.Service("hooks");
webhook(hooks, {
  name: "paid",
  verify: standardWebhooks({
    secret: `whsec_${key.toString("base64")}`,
  }),
  input: Schema.Struct({ invoiceId: Schema.String }),
  execute: () => Effect.void,
});

it("accepts a signed delivery", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { fetch } = yield* TestApp;
      const body = JSON.stringify({ invoiceId: "inv_1" });
      const seconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const signature = createHmac("sha256", key)
        .update(`msg_1.${seconds}.${body}`)
        .digest("base64");
      const response = yield* Effect.promise(() =>
        fetch("/api/hooks/paid", {
          method: "POST",
          body,
          headers: {
            "content-type": "application/json",
            "webhook-id": "msg_1",
            "webhook-timestamp": String(seconds),
            "webhook-signature": `v1,${signature}`,
          },
        }),
      );
      expect(response.status).toBe(200);
    }).pipe(
      Effect.provide(
        TestApp.layer({
          services: [hooks],
          storage: Brick.Storage({ driver: Brick.memory() }),
        }),
      ),
    ),
  ));
```

- The key is the base64 after `whsec_`, decoded. The signed text is `<id>.<timestamp>.<body>`, with the timestamp in seconds.
- For `stripeSignature`, sign `<timestamp>.<body>` in hex with the whole secret, and send `stripe-signature: t=<timestamp>,v1=<signature>`.
