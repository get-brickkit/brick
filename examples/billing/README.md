# Stripe billing webhooks

A SaaS billing backend on `@brickkit/core`. Stripe tells the app when a customer checks out, changes plan, cancels or fails to pay. The app verifies each delivery, runs it once, keeps `customers` and `subscriptions` in SQLite, and emails the customer when a payment fails.

The code is the companion to [Verify Stripe webhooks](https://www.brickkit.dev/docs/guides/verify-stripe-webhooks).

## What it shows

| Part                                           | File                                                                                                             |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| The signing secret, read from the environment  | `src/secrets.ts`                                                                                                 |
| The webhook, verified with `stripeSignature`   | `src/services/billing/webhooks/stripe.webhook.ts`                                                                |
| Payloads checked with Effect Schema            | `src/services/billing/stripe/stripe-event.ts`                                                                    |
| `checkout.session.completed`                   | `src/services/billing/stripe/checkout-completed.ts` creates the customer and the subscription in one transaction |
| `customer.subscription.updated` and `.deleted` | `src/services/billing/stripe/subscription-changed.ts` sets the status and the end of the billing period          |
| `invoice.payment_failed`                       | the webhook emits `billing.paymentFailed`                                                                        |
| The dunning email                              | `src/services/billing/listeners/send-dunning-email.listener.ts`, through `Email` from `src/email.ts`             |
| The current plan and status                    | `src/services/billing/actions/get-subscription.action.ts`                                                        |
| Tables                                         | `src/services/billing/tables/`                                                                                   |

How a delivery moves through the app:

1. Brick checks the body size, then `stripeSignature` checks `Stripe-Signature` against the raw body. A refused delivery answers `401` and nothing else runs. A timestamp more than 5 minutes from now is refused too (`toleranceMs` changes the limit).
2. Brick decodes the body with `StripeEvent`. A malformed event of a type the app handles answers `400`. An event type the app does not handle is acknowledged with `200`, so Stripe does not retry it.
3. Brick claims the event id in the app's storage. A second delivery of the same id answers `{ "duplicate": true }` and does nothing. When the handler fails, Brick releases the claim, so Stripe's retry runs the event again.
4. The handler writes to the database. For a failed payment it records `billing.paymentFailed` in the outbox, and the listener sends the email after the commit.

Three choices to know about:

- **Event order is not guaranteed.** A `customer.subscription.updated` event can arrive before the `checkout.session.completed` that creates the subscription. The handler then answers `404`, and Stripe sends the event again later. The dunning listener does the same for a customer that is not recorded yet: it fails, and Brick retries the delivery with a growing delay.
- **Checkout carries no billing period.** `currentPeriodEnd` is `null` until the first `customer.subscription.updated`. The plan comes from `metadata.plan`, which your code sets when it creates the Checkout session.
- **Only subscription sessions are recorded.** A Checkout session in `payment` or `setup` mode has no subscription, so the webhook answers `200` and stores nothing.

The payloads follow Stripe API version `2025-03-31.basil` or later, where `current_period_end` lives on the subscription item.

## Run

```sh
bun install
cd examples/billing
cp .env.example .env
bun run dev
```

The server listens on `http://localhost:4400`. Put the signing secret of your Stripe webhook endpoint in `.env`, or use `whsec_replace_me` to follow the walkthrough below.

Sign a test event the way Stripe does and send it:

```sh
SECRET=whsec_replace_me
BODY='{"id":"evt_1","type":"checkout.session.completed","data":{"object":{"mode":"subscription","customer":"cus_1","customer_details":{"email":"ada@example.com"},"subscription":"sub_1","payment_status":"paid","metadata":{"plan":"pro"}}}}'
T=$(date +%s)
SIG=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
curl -si localhost:4400/api/billing/stripe \
  -H "content-type: application/json" \
  -H "stripe-signature: t=$T,v1=$SIG" \
  -d "$BODY"
```

```text
HTTP/1.1 200 OK
{"ok":true}
```

Send the same command again and Brick answers `{"duplicate":true}`. Change `v1=$SIG` to `v1=deadbeef` and it answers `401`.

Read the subscription:

```sh
curl -s "localhost:4400/api/billing/get-subscription?customerId=cus_1"
```

```json
{ "id": "sub_1", "plan": "pro", "status": "active", "currentPeriodEnd": null }
```

## Test locally with the Stripe CLI

Install the [Stripe CLI](https://docs.stripe.com/stripe-cli) and run `stripe login`. Forward the four events the app handles to the webhook:

```sh
stripe listen \
  --events checkout.session.completed,customer.subscription.updated,customer.subscription.deleted,invoice.payment_failed \
  --forward-to localhost:4400/api/billing/stripe
```

The CLI prints `Your webhook signing secret is whsec_...`. Put that value in `.env` as `STRIPE_WEBHOOK_SECRET` and restart `bun run dev`. The secret stays the same each time you run `stripe listen`. `stripe listen --print-secret` prints it alone.

In a second terminal, trigger events:

```sh
stripe trigger checkout.session.completed
stripe trigger invoice.payment_failed
```

`stripe listen` shows the status the app answered for each forward. The events Stripe makes up belong to customers and subscriptions the app has never seen. `invoice.payment_failed` therefore answers `200`, and the dunning listener keeps failing and retrying in the dev log until a `checkout.session.completed` records that customer. To see a whole flow, create a subscription Checkout session in test mode with `metadata[plan]` set and pay it with the test card `4242 4242 4242 4242`.

## Test

```sh
bun run test
```

The tests build the app with `TestApp.layer`, swap the console `Email` for a recorder, and sign their own payloads with the secret in `.env.test`. They cover a valid event, a wrong or missing signature, a stale timestamp, a duplicate, an unknown event type, out-of-order events, a cancellation, and a dunning email that waits for its customer on a `TestClock`.

## Before you run this for real

- **Storage.** Brick remembers event ids in `memory()` here, so a restart forgets them and several processes do not share them. Use `redis()` in `src/app.ts` for production.
- **Database.** `syncSchema` creates the tables on start. A real app changes them with [migrations](https://www.brickkit.dev/docs/migrations).
- **`getSubscription`** identifies a customer by id, with a rate limit and no sign-in. Read the customer from the session instead.
- **Email.** `ConsoleEmail` prints the message. Provide your mail service as `Email` in the app layer.

## Where each part is documented

| Part                                            | Docs                                                                                                                                      |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `billing.webhook`, `stripeSignature`, event ids | [Webhooks](https://www.brickkit.dev/docs/webhooks), [Verify Stripe webhooks](https://www.brickkit.dev/docs/guides/verify-stripe-webhooks) |
| `defineSecret`                                  | [Configuration and secrets](https://www.brickkit.dev/docs/configuration-and-secrets)                                                      |
| Tables, `runInTransaction`                      | [Database](https://www.brickkit.dev/docs/database)                                                                                        |
| `billing.events`, `defineListener`, the outbox  | [Events and listeners](https://www.brickkit.dev/docs/events-and-listeners)                                                                |
| `getSubscription`, `rateLimit`                  | [Services and actions](https://www.brickkit.dev/docs/services-and-actions), [Rate limits](https://www.brickkit.dev/docs/rate-limits)      |
| `Email` and its layers                          | [Layers and dependencies](https://www.brickkit.dev/docs/layers-and-dependencies)                                                          |
| `src/services/` layout                          | [Project structure](https://www.brickkit.dev/docs/project-structure)                                                                      |
| `TestApp.layer`, `TestClock`                    | [Testing](https://www.brickkit.dev/docs/testing), [Test with a fake clock](https://www.brickkit.dev/docs/guides/test-with-a-fake-clock)   |
