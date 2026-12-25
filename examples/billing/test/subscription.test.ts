import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { billingApp, subscriptionEvent } from "./support";

describe("subscription state", () => {
  it("records the plan, the status and the end of the billing period", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(
          subscriptionEvent("evt_1", "customer.subscription.created"),
        );
        expect(yield* app.subscription()).toEqual({
          status: 200,
          body: {
            id: "sub_1",
            plan: "pro",
            status: "active",
            currentPeriodEnd: "2027-01-15T08:00:00.000Z",
          },
        });
      }),
    ));

  it("takes the plan from the price id when the price has no lookup key", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(
          subscriptionEvent("evt_1", "customer.subscription.created", {
            lookupKey: null,
          }),
        );
        expect(yield* app.subscription()).toMatchObject({
          body: { plan: "price_1" },
        });
      }),
    ));

  it("records a trial as trialing, not active", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(
          subscriptionEvent("evt_1", "customer.subscription.created", {
            status: "trialing",
          }),
        );
        expect(yield* app.subscription()).toMatchObject({
          body: { status: "trialing" },
        });
      }),
    ));

  it("saves a plan change and the new billing period", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(
          subscriptionEvent("evt_1", "customer.subscription.created"),
        );
        yield* app.deliver(
          subscriptionEvent(
            "evt_2",
            "customer.subscription.updated",
            { lookupKey: "team", periodEnd: 1_810_000_000 },
            1_790_000_100,
          ),
        );
        expect(yield* app.subscription()).toMatchObject({
          body: { plan: "team", currentPeriodEnd: "2027-05-11T01:46:40.000Z" },
        });
      }),
    ));

  it("becomes canceled on customer.subscription.deleted", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(
          subscriptionEvent("evt_1", "customer.subscription.created"),
        );
        yield* app.deliver(
          subscriptionEvent(
            "evt_2",
            "customer.subscription.deleted",
            { status: "canceled" },
            1_790_000_100,
          ),
        );
        expect(yield* app.subscription()).toMatchObject({
          body: { status: "canceled" },
        });
      }),
    ));
});

describe("events that arrive out of order", () => {
  it("ignores a late update that is older than the state it would overwrite", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(
          subscriptionEvent(
            "evt_2",
            "customer.subscription.updated",
            { status: "past_due" },
            1_790_000_200,
          ),
        );
        const late = yield* app.deliver(
          subscriptionEvent(
            "evt_1",
            "customer.subscription.created",
            { status: "active" },
            1_790_000_100,
          ),
        );
        expect(late.status).toBe(200);
        expect(yield* app.subscription()).toMatchObject({
          body: { status: "past_due" },
        });
      }),
    ));

  it("keeps a subscription canceled when an older update arrives after the deletion", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(
          subscriptionEvent("evt_1", "customer.subscription.created"),
        );
        yield* app.deliver(
          subscriptionEvent(
            "evt_3",
            "customer.subscription.deleted",
            { status: "canceled" },
            1_790_000_300,
          ),
        );
        const late = yield* app.deliver(
          subscriptionEvent(
            "evt_2",
            "customer.subscription.updated",
            { status: "active" },
            1_790_000_200,
          ),
        );
        expect(late.status).toBe(200);
        expect(yield* app.subscription()).toMatchObject({
          body: { status: "canceled" },
        });
      }),
    ));

  it("never moves a canceled subscription back, even for a newer event", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(
          subscriptionEvent(
            "evt_1",
            "customer.subscription.deleted",
            { status: "canceled" },
            1_790_000_100,
          ),
        );
        yield* app.deliver(
          subscriptionEvent(
            "evt_2",
            "customer.subscription.updated",
            { status: "active" },
            1_790_000_200,
          ),
        );
        expect(yield* app.subscription()).toMatchObject({
          body: { status: "canceled" },
        });
      }),
    ));
});

describe("getSubscription", () => {
  it("answers 401 without a token", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.send(
          new Request("http://localhost/api/billing/get-subscription"),
        );
        expect(answer.status).toBe(401);
      }),
    ));

  it("answers 401 for a token it does not know", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        // The last one is Ada's, without the scheme.
        for (const authorization of [
          "Bearer stolen-token",
          "Bearer constructor",
          "Bearer __proto__",
          "ada-token",
        ])
          expect(yield* app.subscription(authorization)).toMatchObject({
            status: 401,
          });
      }),
    ));

  it("shows a customer only their own subscription", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        yield* app.deliver(
          subscriptionEvent("evt_1", "customer.subscription.created"),
        );
        expect(yield* app.subscription("Bearer grace-token")).toMatchObject({
          status: 404,
        });
      }),
    ));
});
