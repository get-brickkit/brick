import { expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  defineService,
  defineStorage,
  memory,
  standardWebhooks,
  stripeSignature,
} from "../src";
import { TestApp } from "../src/testing";

const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const BODY = '{"id":"evt_1"}';

/** A service with a Stripe and a Standard Webhooks endpoint, both on the default 5 minute tolerance. */
const billing = () => {
  const service = defineService("billing");
  const input = Schema.Struct({ id: Schema.String });
  service.webhook({
    name: "stripe",
    verify: stripeSignature({ secret: SECRET }),
    input,
    eventId: ({ input }) => Effect.succeed(input.id),
    execute: () => Effect.void,
  });
  service.webhook({
    name: "standard",
    verify: standardWebhooks({ secret: SECRET }),
    input,
    execute: () => Effect.void,
  });
  return service;
};

const key = Buffer.from(SECRET.slice("whsec_".length), "base64");

it("checks a webhook's timestamp on the Effect clock, so TestClock expires it", async () => {
  const statuses = await Effect.runPromise(
    Effect.gen(function* () {
      const { fetch } = yield* TestApp;
      const t = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const post = (path: string, headers: Record<string, string>) =>
        Effect.promise(() =>
          fetch(`/api/billing/${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: BODY,
          }),
        ).pipe(Effect.map((response) => response.status));
      const stripe = {
        "stripe-signature": `t=${t},v1=${createHmac("sha256", SECRET).update(`${t}.${BODY}`).digest("hex")}`,
      };
      const standard = {
        "webhook-id": "msg_1",
        "webhook-timestamp": String(t),
        "webhook-signature": `v1,${createHmac("sha256", key).update(`msg_1.${t}.${BODY}`).digest("base64")}`,
      };
      const fresh = [
        yield* post("stripe", stripe),
        yield* post("standard", standard),
      ];
      yield* TestClock.adjust("301 seconds");
      const stale = [
        yield* post("stripe", stripe),
        yield* post("standard", standard),
      ];
      return { fresh, stale };
    }).pipe(
      Effect.provide(
        TestApp.layer({
          services: [billing()],
          storage: defineStorage({ driver: memory() }),
        }),
      ),
    ),
  );
  expect(statuses).toEqual({ fresh: [200, 200], stale: [401, 401] });
});
