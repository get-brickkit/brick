import { expect, it } from "bun:test";
import { Context, Effect, Layer, Option, Schema, Tracer } from "effect";
import * as Brick from "../src";

class Actor extends Context.Service<Actor, { id: string }>()("spans/Actor") {}
const spanName = Effect.map(Effect.option(Effect.currentSpan), (span) =>
  Option.isSome(span) ? span.value.name : null,
);

const ask = async (options: Partial<Brick.AppOptions>) => {
  const seen: (string | null)[] = [];
  const service = Brick.Service("spans", {
    middleware: [
      Brick.Middleware({
        provides: Actor,
        resolve: function* () {
          seen.push(yield* spanName);
          return { id: "a" };
        },
      }),
    ],
  });
  service.action({
    name: "get",
    method: "GET",
    path: "/",
    output: Schema.Struct({ id: Schema.String }),
    execute: function* () {
      seen.push(yield* spanName);
      return yield* Actor;
    },
  });
  const app = Brick.App({
    services: [service],
    requestLogging: false,
    ...options,
  } as Brick.AppOptions);
  // The first request builds the app's layer, and goes through Effect's router.
  await app.start();
  const response = await app.fetch(new Request("http://localhost/api/spans"));
  expect([response.status, await response.json()]).toEqual([200, { id: "a" }]);
  await app.stop();
  return seen;
};
const names = ["spans/Actor.resolve", "spans.get"];

it("a request makes a span for each callback", async () => {
  expect(await ask({})).toEqual(names);
});

it("unrecordedSpans: false makes none while nothing records them", async () => {
  expect(await ask({ unrecordedSpans: false })).toEqual([null, null]);
  // Another app of the process keeps its own.
  expect(await ask({})).toEqual(names);
});

it("unrecordedSpans: false keeps them for telemetry and for the app's own tracer", async () => {
  expect(await ask({ unrecordedSpans: false, telemetry: true })).toEqual(names);
  const recorded: string[] = [];
  const layer = Layer.succeed(Tracer.Tracer)(
    Tracer.make({
      span: (options) => {
        recorded.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    }),
  );
  expect(await ask({ unrecordedSpans: false, layer })).toEqual(names);
  expect(recorded).toEqual(expect.arrayContaining(names));
});
