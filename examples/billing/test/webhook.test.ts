import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  billingApp,
  secondsAgo,
  signedRequest,
  subscriptionEvent,
} from "./support";

const created = (id: string) =>
  subscriptionEvent(id, "customer.subscription.created");
const missing = { status: 404 };

describe("the Stripe webhook", () => {
  it("accepts a signed event and stores the subscription", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver(created("evt_1"));
        expect(answer).toEqual({ status: 200, body: { ok: true } });
        expect(yield* app.subscription()).toMatchObject({ status: 200 });
      }),
    ));

  it("refuses a signature made with another secret", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver(created("evt_1"), {
          secret: "whsec_someone_else",
        });
        expect(answer.status).toBe(401);
        expect(yield* app.subscription()).toMatchObject(missing);
      }),
    ));

  it("refuses a delivery with no signature header", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const { url, method, body } = signedRequest(created("evt_1"));
        const answer = yield* app.send(
          new Request(url, { method, body, headers: {} }),
        );
        expect(answer.status).toBe(401);
      }),
    ));

  it("refuses a correctly signed event whose timestamp is outside the tolerance", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver(created("evt_1"), {
          timestamp: secondsAgo(10 * 60),
        });
        expect(answer.status).toBe(401);
        expect(yield* app.subscription()).toMatchObject(missing);
      }),
    ));

  it("runs an event once, however often Stripe sends it", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const first = yield* app.deliver(created("evt_1"));
        const again = yield* app.deliver(created("evt_1"));
        expect(first.body).toEqual({ ok: true });
        expect(again).toEqual({ status: 200, body: { duplicate: true } });
      }),
    ));

  it("answers 409 to a copy that arrives while the first is still running, so Stripe retries it", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answers = yield* Effect.all(
          [app.deliver(created("evt_1")), app.deliver(created("evt_1"))],
          { concurrency: "unbounded" },
        );
        expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
      }),
    ));

  it("acknowledges an event type it does not handle", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver({
          id: "evt_9",
          type: "checkout.session.completed",
          data: { object: { id: "cs_1", mode: "subscription" } },
        });
        expect(answer).toEqual({ status: 200, body: { ok: true } });
      }),
    ));

  it("answers 400 to a handled event type with a malformed object", () =>
    billingApp().run((app) =>
      Effect.gen(function* () {
        const answer = yield* app.deliver({
          id: "evt_1",
          created: 1_790_000_000,
          type: "customer.subscription.created",
          data: { object: { id: "sub_1", customer: "cus_ada" } },
        });
        expect(answer.status).toBe(400);
      }),
    ));
});
