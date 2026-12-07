import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  billingApp,
  checkoutCompleted,
  secondsAgo,
  signedRequest,
} from "./support";

const missing = { status: 404 };

describe("the Stripe webhook", () => {
  it("accepts a signed event and stores the subscription", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver(checkoutCompleted("evt_1"));
        expect(answer.status).toBe(200);
        const stored = yield* app.subscription("cus_1");
        expect(stored).toMatchObject({
          status: 200,
          body: {
            id: "sub_1",
            plan: "pro",
            status: "active",
            currentPeriodEnd: null,
          },
        });
      }),
    ));

  it("refuses a signature made with another secret", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver(checkoutCompleted("evt_1"), {
          secret: "whsec_someone_else",
        });
        expect(answer.status).toBe(401);
        expect(yield* app.subscription("cus_1")).toMatchObject(missing);
      }),
    ));

  it("refuses a delivery with no signature header", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const { url, method, body } = signedRequest(checkoutCompleted("evt_1"));
        const answer = yield* app.send(
          new Request(url, { method, body, headers: {} }),
        );
        expect(answer.status).toBe(401);
      }),
    ));

  it("refuses a correctly signed event whose timestamp is outside the tolerance", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver(checkoutCompleted("evt_1"), {
          timestamp: secondsAgo(10 * 60),
        });
        expect(answer.status).toBe(401);
        expect(yield* app.subscription("cus_1")).toMatchObject(missing);
      }),
    ));

  it("runs an event once, however often Stripe sends it", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const first = yield* app.deliver(checkoutCompleted("evt_1"));
        const again = yield* app.deliver(checkoutCompleted("evt_1"));
        expect(first.body).toEqual({ ok: true });
        expect(again).toEqual({ status: 200, body: { duplicate: true } });
      }),
    ));

  it("acknowledges an event type it does not handle", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver({
          id: "evt_9",
          type: "charge.succeeded",
          data: { object: { id: "ch_1" } },
        });
        expect(answer).toEqual({ status: 200, body: { ok: true } });
      }),
    ));

  it("acknowledges a one-time Checkout payment and stores no subscription", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver({
          id: "evt_1",
          type: "checkout.session.completed",
          data: { object: { id: "cs_2", mode: "payment", customer: null } },
        });
        expect(answer).toEqual({ status: 200, body: { ok: true } });
        expect(yield* app.subscription("cus_1")).toMatchObject(missing);
      }),
    ));

  it("answers 400 to a handled event type with a malformed object", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver({
          id: "evt_1",
          type: "checkout.session.completed",
          data: { object: { mode: "subscription", customer: "cus_1" } },
        });
        expect(answer.status).toBe(400);
      }),
    ));
});
