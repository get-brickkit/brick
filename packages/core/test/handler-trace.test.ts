import { expect, it } from "bun:test";
import { Cause, Effect, Exit, Schema, Tracer } from "effect";
import * as Brick from "../src";
import { handler } from "../src/handler";
import { track } from "./helpers";

const fail = handler("shop.pay", function* () {
  return yield* Effect.fail(new Error("declined"));
});
const outer = handler("shop.order", function* () {
  return yield* fail();
});
const traceOf = (effect: Effect.Effect<unknown, unknown>) => {
  const exit = Effect.runSyncExit(effect);
  if (!Exit.isFailure(exit)) throw new Error("it did not fail");
  return Cause.pretty(exit.cause)
    .split("\n")
    .map((line) => line.trim().split(" (")[0])
    .filter((line) => line?.startsWith("at shop."));
};

it("names each handler in the trace of an error, innermost first", () => {
  expect(traceOf(outer())).toEqual(["at shop.pay", "at shop.order"]);
});

it("runs a generator handler as a span of the tracer there is", () => {
  const spans: string[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      spans.push(options.name);
      return new Tracer.NativeSpan(options);
    },
  });
  Effect.runSyncExit(Effect.withTracer(outer(), tracer));
  expect(spans).toEqual(["shop.order", "shop.pay"]);
});

it("gives an action's generator its span without a tracer, on the first request and after", async () => {
  const shop = Brick.Service("shop");
  shop.action({
    name: "span",
    method: "GET",
    output: Schema.String,
    execute: function* () {
      return (yield* Effect.orDie(Effect.currentSpan)).name;
    },
  });
  const app = track(Brick.App({ services: [shop], requestLogging: false }));
  for (const _ of [1, 2]) {
    const answer = await app.fetch(new Request("http://x/api/shop/span"));
    expect(await answer.text()).toBe("shop.span");
  }
});
