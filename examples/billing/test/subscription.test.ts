import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { billingApp, checkoutCompleted, subscriptionEvent } from "./support";

describe("subscription status", () => {
  it("follows customer.subscription.updated, with the end of the billing period", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(checkoutCompleted("evt_1"));
        const answer = yield* app.deliver(
          subscriptionEvent(
            "evt_2",
            "customer.subscription.updated",
            "past_due",
            1_800_000_000,
          ),
        );
        expect(answer.status).toBe(200);
        expect(yield* app.subscription("cus_1")).toMatchObject({
          body: {
            plan: "pro",
            status: "past_due",
            currentPeriodEnd: "2027-01-15T08:00:00.000Z",
          },
        });
      }),
    ));

  it("becomes canceled on customer.subscription.deleted", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(checkoutCompleted("evt_1"));
        yield* app.deliver(
          subscriptionEvent(
            "evt_2",
            "customer.subscription.deleted",
            "canceled",
          ),
        );
        expect(yield* app.subscription("cus_1")).toMatchObject({
          body: { status: "canceled" },
        });
      }),
    ));

  it("asks Stripe to retry an update that arrives before its checkout", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const update = subscriptionEvent(
          "evt_2",
          "customer.subscription.updated",
          "active",
        );
        expect((yield* app.deliver(update)).status).toBe(404);
        yield* app.deliver(checkoutCompleted("evt_1"));
        expect((yield* app.deliver(update)).status).toBe(200);
        expect(yield* app.subscription("cus_1")).toMatchObject({
          body: { status: "active" },
        });
      }),
    ));

  it("answers 404 for a customer with no subscription", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        expect(yield* app.subscription("cus_unknown")).toMatchObject({
          status: 404,
        });
      }),
    ));
});
