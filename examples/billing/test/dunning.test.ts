import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { billingApp, checkoutCompleted, paymentFailed } from "./support";

describe("the dunning email", () => {
  it("goes to the customer when a payment fails", () => {
    const { sent, run } = billingApp();
    return run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(checkoutCompleted("evt_1"));
        yield* app.deliver(paymentFailed("evt_2"));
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
        yield* app.deliver(checkoutCompleted("evt_1"));
        yield* app.deliver(paymentFailed("evt_2"));
        yield* app.deliver(paymentFailed("evt_2"));
        yield* app.drain;
        expect(sent).toHaveLength(1);
      }),
    );
  });

  it("waits for a customer that checkout has not recorded yet, then retries", () => {
    const { sent, run } = billingApp();
    return run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(paymentFailed("evt_2"));
        yield* app.drain;
        expect(sent).toHaveLength(0);
        yield* app.deliver(checkoutCompleted("evt_1"));
        yield* TestClock.adjust("2 seconds");
        yield* app.drain;
        expect(sent).toHaveLength(1);
      }),
    );
  });
});
