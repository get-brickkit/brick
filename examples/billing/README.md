# Stripe billing webhooks

A SaaS billing backend on `@brickkit/core` and `@brickkit/webhooks`. Stripe tells the app when a subscription starts, changes or ends, and when a payment fails. The app verifies each delivery, runs it once, keeps the `subscriptions` in SQLite, and emails the customer when a payment fails. A signed-in customer reads their own subscription.

The code is the companion to [Verify Stripe webhooks](https://www.brickkit.dev/docs/guides/verify-stripe-webhooks).

## What it shows

| Part                                                       | File                                                                                                   | Docs                                                                                                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The signing secret, declared as an Effect `Config`         | `src/secrets.ts`                                                                                       | [Configuration and secrets](https://www.brickkit.dev/docs/configuration-and-secrets)                                                                         |
| The webhook, verified with `stripeSignature`               | `src/services/billing/webhooks/stripe.webhook.ts`                                                      | [Webhooks](https://www.brickkit.dev/docs/webhooks), [Verify Stripe webhooks](https://www.brickkit.dev/docs/guides/verify-stripe-webhooks)                    |
| Payloads checked with Effect Schema                        | `src/services/billing/stripe/stripe-event.ts`                                                          | [Webhooks](https://www.brickkit.dev/docs/webhooks)                                                                                                           |
| `customer.subscription.created`, `.updated` and `.deleted` | `src/services/billing/stripe/record-subscription.ts` upserts the subscription, and drops a stale event | [Database](https://www.brickkit.dev/docs/database)                                                                                                           |
| `invoice.payment_failed`                                   | the webhook emits `billing.paymentFailed`                                                              | [Events and listeners](https://www.brickkit.dev/docs/events-and-listeners)                                                                                   |
| The dunning email                                          | `src/services/billing/listeners/send-dunning-email.listener.ts`, through `Email` from `src/email.ts`   | [Events and listeners](https://www.brickkit.dev/docs/events-and-listeners), [Layers and dependencies](https://www.brickkit.dev/docs/layers-and-dependencies) |
| A sign-in with a bearer token                              | `src/auth.ts`                                                                                          | [Authentication](https://www.brickkit.dev/docs/authentication)                                                                                               |
| The signed-in customer's plan and status, rate limited     | `src/services/billing/actions/get-subscription.action.ts`                                              | [Services and actions](https://www.brickkit.dev/docs/services-and-actions), [Rate limits](https://www.brickkit.dev/docs/rate-limits)                         |
| Tables                                                     | `src/services/billing/tables/`                                                                         | [Database](https://www.brickkit.dev/docs/database)                                                                                                           |
| One folder per service                                     | `src/services/`                                                                                        | [Project structure](https://www.brickkit.dev/docs/project-structure)                                                                                         |
| Tests on `TestApp.layer`, with a `TestClock`               | `test/`                                                                                                | [Testing](https://www.brickkit.dev/docs/testing), [Test with a fake clock](https://www.brickkit.dev/docs/guides/test-with-a-fake-clock)                      |

How a delivery moves through the app:

1. Brick checks the body size, then `stripeSignature` checks `Stripe-Signature` against the raw body. A refused delivery answers `401` and nothing else runs. A timestamp more than 5 minutes from now is refused too (`toleranceMs` changes the limit).
2. Brick decodes the body with `StripeEvent`. A malformed event of a type the app handles answers `400`. An event type the app does not handle is acknowledged with `200`, so Stripe does not retry it.
3. Brick claims the event id in the app's storage. A second delivery of the same id answers `{ "duplicate": true }` and does nothing. A copy that arrives while the first is still running answers `409`, and Stripe retries it. When the handler fails, Brick releases the claim, so Stripe's retry runs the event again.
4. The handler writes to the database. For a failed payment it records `billing.paymentFailed` in the outbox, and the listener sends the email after the commit.

Four choices to know about:

- **The subscription events are the source of truth.** `customer.subscription.created`, `.updated` and `.deleted` carry the whole subscription, so each one is an upsert: the customer, the status (a trial is `trialing`, not `active`), the end of the billing period, and the plan. The plan is the price's `lookup_key`, or the price id when the price has none. A plan change arrives as `.updated` and is saved. No event has to arrive first, so the app never answers an error to wait for another event.
- **Event order is not guaranteed.** Each event carries Stripe's `created` time, and the row stores the time of the last event applied. An event older than that is acknowledged with `200` and changes nothing, and a subscription that is `canceled` or `incomplete_expired` never changes again.
- **The dunning email goes to `customer_email` on the invoice**, so it works for customers who did not check out through your code. An invoice without an email is logged and skipped. The idempotency key is the Stripe event id, so a redelivered outbox row does not send a second email.
- **Events the app does not list are acknowledged.** `checkout.session.completed` is one of them: the subscription event that follows it has everything the app records.

The payloads follow Stripe API version `2026-11-18.endive`, where `current_period_end` lives on the subscription item. Set the same API version on the webhook endpoint in the Stripe dashboard, because an endpoint sends the payload shape of its own version.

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
BODY='{"id":"evt_1","created":1790000000,"type":"customer.subscription.created","data":{"object":{"id":"sub_1","customer":"cus_ada","status":"active","created":1789000000,"items":{"data":[{"current_period_end":1800000000,"price":{"id":"price_1","lookup_key":"pro"}}]}}}}'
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

Read the subscription as `cus_ada`. The demo tokens in `src/auth.ts` stand for a real session or signed token:

```sh
curl -s localhost:4400/api/billing/get-subscription -H "authorization: Bearer ada-token"
```

```json
{
  "id": "sub_1",
  "plan": "pro",
  "status": "active",
  "currentPeriodEnd": "2027-01-15T08:00:00.000Z"
}
```

Without the header the call answers `401`, and `grace-token` answers `404` because `cus_grace` has no subscription.

## Test locally with the Stripe CLI

Install the [Stripe CLI](https://docs.stripe.com/stripe-cli) and run `stripe login`. Forward the four events the app handles to the webhook:

```sh
stripe listen \
  --events customer.subscription.created,customer.subscription.updated,customer.subscription.deleted,invoice.payment_failed \
  --forward-to localhost:4400/api/billing/stripe
```

The CLI prints `Your webhook signing secret is whsec_...`. Put that value in `.env` as `STRIPE_WEBHOOK_SECRET` and restart `bun run dev`. The secret stays the same each time you run `stripe listen`. `stripe listen --print-secret` prints it alone.

In a second terminal, trigger events:

```sh
stripe trigger customer.subscription.created
stripe trigger invoice.payment_failed
```

`stripe listen` shows the status the app answered for each forward. Each event is a complete subscription or invoice, so none has to wait for another. A payload in an older API version than `2026-11-18.endive` fails the `StripeEvent` check and answers `400`: set the version of your account or webhook endpoint first.

## Test

```sh
bun run test
```

The tests build the app with `TestApp.layer`, swap the console `Email` for a recorder, and sign their own payloads with the secret in `.env.test`. They cover a valid event, a wrong or missing signature, a stale timestamp, a duplicate and a concurrent duplicate (`409`), an unknown event type, a trial, a plan change, a cancellation, events that arrive out of order, a customer who signs in with the wrong or no token, and a dunning email that retries after a mail outage on a `TestClock`.

## Before you run this for real

- **Storage.** Brick remembers event ids in the app's storage. `src/app.ts` uses `redis()` when `REDIS_URL` is set and `memory()` otherwise. `memory()` is lost on restart and not shared between processes, so a restart or a second process would run an event twice. Set `REDIS_URL` in production.
- **Database.** `syncSchema` creates the tables on start. A real app changes them with [migrations](https://www.brickkit.dev/docs/migrations).
- **Sign-in.** `src/auth.ts` maps two demo tokens to Stripe customer ids. Resolve a real session or signed token to the customer instead.
- **Email.** `ConsoleEmail` prints the message. Provide your mail service as `Email` in the app layer.
