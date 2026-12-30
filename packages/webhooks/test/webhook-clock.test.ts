import { expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import * as Brick from "../../core/src";
import { TestApp } from "../../core/src/testing";
import { waitFor } from "../../core/test/events-helpers";
import { standardWebhooks, stripeSignature, webhook } from "../src";

const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const BODY = '{"id":"evt_1"}';

/** A service with a Stripe and a Standard Webhooks endpoint, both on the default 5 minute tolerance. */
const billing = () => {
  const service = Brick.Service("billing");
  const input = Schema.Struct({ id: Schema.String });
  webhook(service, {
    name: "stripe",
    verify: stripeSignature({ secret: SECRET }),
    input,
    eventId: ({ input }) => Effect.succeed(input.id),
    execute: () => Effect.void,
  });
  webhook(service, {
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
          storage: Brick.Storage({ driver: Brick.memory() }),
        }),
      ),
    ),
  );
  expect(statuses).toEqual({ fresh: [200, 200], stale: [401, 401] });
});

it("renews a delivery's marker only while it holds it, so a handled event stays handled", async () => {
  const driver = Brick.memory();
  const keys: string[] = [];
  const storage = Brick.Storage({
    driver: {
      ...driver,
      putIfAbsent: (key, ...rest) => {
        keys.push(key);
        return driver.putIfAbsent(key, ...rest);
      },
    },
  });
  const service = Brick.Service("billing");
  let runs = 0;
  webhook(service, {
    name: "slow",
    verify: () => Effect.succeed(true),
    input: Schema.Struct({ id: Schema.String }),
    eventId: ({ input }) => Effect.succeed(input.id),
    execute: () =>
      Effect.suspend(() => (++runs === 1 ? Effect.never : Effect.void)),
  });
  const answers = await Effect.runPromise(
    Effect.gen(function* () {
      const { fetch } = yield* TestApp;
      const send = Effect.promise(async () => {
        const response = await fetch("/api/billing/slow", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: BODY,
        });
        return [response.status, await response.json()];
      });
      yield* Effect.forkScoped(send);
      yield* Effect.promise(() => waitFor(() => runs === 1));
      // The storage was down for longer than the marker lives, so it is gone, and the provider's retry runs.
      yield* Effect.promise(() => driver.delete(keys[0]!));
      const retried = yield* send;
      yield* TestClock.adjust("2 minutes");
      return [retried, yield* send];
    }).pipe(
      Effect.scoped,
      Effect.provide(TestApp.layer({ services: [service], storage })),
    ),
  );
  expect(answers).toEqual([
    [200, { ok: true }],
    [200, { duplicate: true }],
  ]);
  expect(runs).toBe(2);
});
