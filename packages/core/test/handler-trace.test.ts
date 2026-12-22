import { expect, it } from "bun:test";
import { Cause, Effect, Exit, Tracer } from "effect";
import { handler } from "../src/handler";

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

it("names each handler in the trace of an error, innermost first, without a tracer", () => {
  expect(traceOf(outer())).toEqual(["at shop.pay", "at shop.order"]);
});

it("runs a generator handler as a span of the tracer there is, and as none without one", () => {
  const spans: string[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      spans.push(options.name);
      return new Tracer.NativeSpan(options);
    },
  });
  Effect.runSyncExit(outer());
  expect(spans).toEqual([]);
  Effect.runSyncExit(Effect.withTracer(outer(), tracer));
  expect(spans).toEqual(["shop.order", "shop.pay"]);
});
