import { createHmac } from "node:crypto";
import { defineStorage, memory } from "@brickkit/core";
import { TestApp } from "@brickkit/core/testing";
import { Effect, Layer } from "effect";
import "../_brick/services.gen";
import { Email, type EmailMessage, EmailUnavailable } from "../src/email";
import { stripeWebhookSecret } from "../src/secrets";
import { billing, Migrated } from "../src/services/billing/billing.service";
import { sendDunningEmail } from "../src/services/billing/listeners/send-dunning-email.listener";

const nowInSeconds = () => Math.floor(Date.now() / 1000);

export const subscriptionEvent = (
  id: string,
  type:
    | "customer.subscription.created"
    | "customer.subscription.updated"
    | "customer.subscription.deleted",
  subscription: {
    readonly status?: string;
    readonly lookupKey?: string | null;
    readonly periodEnd?: number;
    readonly customer?: string;
  } = {},
  created = 1_790_000_000,
) => ({
  id,
  object: "event",
  created,
  type,
  data: {
    object: {
      id: "sub_1",
      object: "subscription",
      customer: subscription.customer ?? "cus_ada",
      status: subscription.status ?? "active",
      created: 1_789_000_000,
      items: {
        data: [
          {
            id: "si_1",
            current_period_end: subscription.periodEnd ?? 1_800_000_000,
            price: {
              id: "price_1",
              lookup_key:
                subscription.lookupKey === undefined
                  ? "pro"
                  : subscription.lookupKey,
            },
          },
        ],
      },
    },
  },
});

export const paymentFailed = (
  id: string,
  customerEmail: string | null = "ada@example.com",
) => ({
  id,
  object: "event",
  created: 1_790_000_000,
  type: "invoice.payment_failed",
  data: {
    object: {
      id: "in_1",
      customer: "cus_ada",
      customer_email: customerEmail,
      amount_due: 1900,
    },
  },
});

export interface Delivery {
  /** Seconds since the epoch in the `t` of the header. Default: now. */
  readonly timestamp?: number;
  readonly secret?: string;
}

/** Signs a delivery the way Stripe does: HMAC-SHA256 of `<t>.<body>` in `Stripe-Signature`. */
export const signedRequest = (event: unknown, delivery: Delivery = {}) => {
  const body = JSON.stringify(event);
  const timestamp = delivery.timestamp ?? nowInSeconds();
  const signature = createHmac(
    "sha256",
    delivery.secret ?? stripeWebhookSecret.require(),
  )
    .update(`${timestamp}.${body}`)
    .digest("hex");
  return new Request("http://localhost/api/billing/stripe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": `t=${timestamp},v1=${signature}`,
    },
    body,
  });
};

export const secondsAgo = (seconds: number) => nowInSeconds() - seconds;

export interface Answer {
  readonly status: number;
  readonly body: unknown;
}

export interface BillingApp {
  readonly send: (request: Request) => Effect.Effect<Answer>;
  /** Signs `event` and posts it to the webhook. */
  readonly deliver: (
    event: unknown,
    delivery?: Delivery,
  ) => Effect.Effect<Answer>;
  /** Reads the subscription as the holder of `token`. Default: Ada's token. */
  readonly subscription: (token?: string) => Effect.Effect<Answer>;
  /** Delivers the events that are due to their listeners. */
  readonly drain: Effect.Effect<number>;
}

/** The app with an email recorder in place of the console, which refuses the first `emailFailures` messages. Each call has its own database, event ids and recorder. */
export function billingApp(emailFailures = 0) {
  const sent: EmailMessage[] = [];
  let failuresLeft = emailFailures;
  const RecordingEmail = Layer.succeed(Email)({
    send: (message) =>
      Effect.suspend(() =>
        failuresLeft-- > 0
          ? Effect.fail(
              new EmailUnavailable({ message: "The mail service is down" }),
            )
          : Effect.sync(() => void sent.push(message)),
      ),
  });
  const layer = TestApp.layer({
    services: [billing],
    layer: Layer.merge(Migrated, RecordingEmail),
    storage: defineStorage({ driver: memory() }),
    events: { listeners: [sendDunningEmail], dispatch: { timer: false } },
  });
  const run = (
    test: (app: BillingApp) => Effect.Effect<void, unknown, TestApp>,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { app, fetch } = yield* TestApp;
        const events = app.events;
        if (!events) throw new Error("The app has no events");
        const send = (request: Request) =>
          Effect.promise(async () => {
            const response = await fetch(request);
            return { status: response.status, body: await response.json() };
          });
        yield* test({
          send,
          deliver: (event, delivery) => send(signedRequest(event, delivery)),
          subscription: (token = "ada-token") =>
            send(
              new Request("http://localhost/api/billing/get-subscription", {
                headers: { authorization: `Bearer ${token}` },
              }),
            ),
          drain: Effect.promise(() => events.drain()),
        });
      }).pipe(Effect.provide(layer)),
    );
  return { sent, run };
}
