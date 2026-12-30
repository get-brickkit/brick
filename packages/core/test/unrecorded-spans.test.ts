import { expect, it } from "bun:test";
import {
  Context,
  Effect,
  Layer,
  Option,
  References,
  Schema,
  Tracer,
} from "effect";
import { HttpRouter } from "effect/http";
import * as Brick from "../src";
import { recordSpans } from "./record-spans";

class Actor extends Context.Service<Actor, { id: string }>()("spans/Actor") {}
const spanName = Effect.map(Effect.option(Effect.currentSpan), (span) =>
  Option.isSome(span) ? span.value.name : null,
);

const ask = async (
  options: Partial<Brick.AppOptions>,
  host?: Layer.Layer<never>,
) => {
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
  const request = () => new Request("http://localhost/api/spans");
  if (host) {
    const { handler, dispose } = HttpRouter.toWebHandler(
      Brick.layer(app as Brick.App<any, never>).pipe(Layer.provideMerge(host)),
      { disableLogger: true },
    );
    expect((await handler(request())).status).toBe(200);
    await dispose();
    return seen;
  }
  // Effect's router answers the first request, as the app's layer is not built yet.
  for (const _ of ["routed", "direct"]) {
    const response = await app.fetch(request());
    expect([response.status, await response.json()]).toEqual([
      200,
      { id: "a" },
    ]);
  }
  await app.stop();
  expect(seen.slice(0, 2)).toEqual(seen.slice(2));
  return seen.slice(2);
};
const names = ["spans/Actor.resolve", "spans.get"];

it("a request makes a span for each callback", async () => {
  expect(await ask({})).toEqual(names);
});

it("unrecordedSpans: false makes none while nothing records them", async () => {
  expect(await ask({ unrecordedSpans: false })).toEqual([null, null]);
  // Another app of the process keeps its own, also one that turned the tracer off by itself.
  expect(await ask({})).toEqual(names);
  const off = Layer.succeed(References.TracerEnabled)(false);
  expect(await ask({ layer: off })).toEqual(names);
});

it("unrecordedSpans: false keeps them for a listener and for the app's own tracer", async () => {
  const stop = recordSpans();
  expect(await ask({ unrecordedSpans: false })).toEqual(names);
  stop();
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

it("unrecordedSpans: false holds in a host, which keeps its own tracer", async () => {
  expect(await ask({ unrecordedSpans: false }, Layer.empty)).toEqual([
    null,
    null,
  ]);
  expect(await ask({}, Layer.empty)).toEqual(names);
  const tracer = Layer.succeed(Tracer.Tracer)(
    Tracer.make({ span: (options) => new Tracer.NativeSpan(options) }),
  );
  expect(await ask({ unrecordedSpans: false }, tracer)).toEqual(names);
});
