import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { billingApp, paymentFailed } from "./support";

describe("the dunning email", () => {
  it("goes to the email on the invoice", () => {
    const { sent, run } = billingApp();
    return run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(paymentFailed("evt_1"));
        yield* app.drain;
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
          to: "ada@example.com",
          subject: "Your payment failed",
        });
        expect(sent[0]?.text).toContain("in_1");
      }),
    );
  });

  it("is sent once when Stripe delivers the event twice", () => {
    const { sent, run } = billingApp();
    return run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(paymentFailed("evt_1"));
        yield* app.deliver(paymentFailed("evt_1"));
        yield* app.drain;
        expect(sent).toHaveLength(1);
      }),
    );
  });

  it("carries the Stripe event id as its idempotency key", () => {
    const { sent, run } = billingApp();
    return run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(paymentFailed("evt_1"));
        yield* app.drain;
        expect(sent[0]?.idempotencyKey).toBe("evt_1");
      }),
    );
  });

  it("is skipped when the invoice has no email, and Stripe is still answered 200", () => {
    const { sent, run } = billingApp();
    return run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver(paymentFailed("evt_1", null));
        expect(answer).toEqual({ status: 200, body: { ok: true } });
        expect(yield* app.drain).toBe(0);
        expect(sent).toHaveLength(0);
      }),
    );
  });

  it("is retried after the mail service fails, once the retry delay has passed", () => {
    const { sent, run } = billingApp(1);
    return run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(paymentFailed("evt_1"));
        yield* app.drain;
        expect(sent).toHaveLength(0);
        yield* TestClock.adjust("2 seconds");
        yield* app.drain;
        expect(sent).toHaveLength(1);
      }),
    );
  });
});
