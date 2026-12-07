import { expect, it, spyOn } from "bun:test";
import { Context, Effect, Schema } from "effect";
import {
  ValidationError,
  brick,
  defineService,
  middleware,
  toWireError,
} from "../src";
import { postJson, track } from "./helpers";

it("runs an action in-process: validates the input, maps declared errors, returns the output", async () => {
  class DivisionByZero extends Schema.TaggedError<DivisionByZero>()(
    "DivisionByZero",
    { message: Schema.String },
    { httpApiStatus: 400 },
  ) {}
  const math = defineService("math");
  const divide = math.action({
    name: "divide",
    input: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
    output: Schema.Struct({ result: Schema.Number }),
    errors: [DivisionByZero],
    execute: ({ input }) =>
      input.b === 0
        ? Effect.fail(new DivisionByZero({ message: "Cannot divide by zero" }))
        : Effect.succeed({ result: input.a / input.b }),
  });

  expect(await Effect.runPromise(divide.run({ a: 10, b: 2 }))).toEqual({
    result: 5,
  });

  const invalid = await Effect.runPromise(
    // @ts-expect-error a is not a number
    Effect.flip(divide.run({ a: "not a number", b: 2 })),
  );
  expect(invalid).toBeInstanceOf(ValidationError);
  expect((invalid as ValidationError).errors).toEqual([
    { path: "/a", message: expect.any(String) },
  ]);

  const declared = await Effect.runPromise(
    Effect.flip(divide.run({ a: 1, b: 0 })),
  );
  expect(declared).toBeInstanceOf(DivisionByZero);
  expect(toWireError(declared)).toMatchObject({
    code: "DIVISION_BY_ZERO",
    status: 400,
    message: "Cannot divide by zero",
  });
});

it("checks the output: a mismatch is a 500 validation error without its details", async () => {
  const service = defineService("outputs");
  const bad = service.action({
    name: "bad",
    output: Schema.Struct({ id: Schema.String }),
    execute: () => Effect.succeed({ id: 1 as unknown as string }),
  });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const failure = await Effect.runPromise(Effect.flip(bad.run()));
    expect(failure).toBeInstanceOf(ValidationError);
    expect(failure).toMatchObject({ status: 500 });
    const response = await postJson(
      track(brick({ services: [service], requestLogging: false })),
      "/api/outputs/bad",
    );
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body).toMatchObject({ name: "ValidationError", status: 500 });
    expect(body.errors).toBeUndefined();
  } finally {
    log.mockRestore();
  }
});

it("lets execute call another action with the same ctx", async () => {
  class Actor extends Context.Service<Actor, { id: string | null }>()(
    "test/Actor",
  ) {}
  const service = defineService("pair", {
    middleware: [
      middleware({
        provides: Actor,
        resolve: ({ request }) =>
          Effect.succeed({ id: request.headers.get("x-user") }),
      }),
    ],
  });
  const inner = service.action({
    name: "inner",
    execute: function* () {
      return `inner:${(yield* Actor).id}`;
    },
  });
  const outer = service.action({
    name: "outer",
    execute: ({ ctx }) => inner.run(undefined, ctx),
  });
  // The middleware resolves the actor from ctx.request, so no Actor is needed in R.
  const direct = await Effect.runPromise(
    outer.run(undefined, {
      request: new Request("http://localhost", { headers: { "x-user": "u1" } }),
    }) as Effect.Effect<string>,
  );
  expect(direct).toBe("inner:u1");
});

it("strict rejects extra input keys, but the output check drops extra keys instead of failing", async () => {
  const service = defineService("strictout");
  service.action({
    name: "go",
    strict: true,
    input: Schema.Struct({ a: Schema.String }),
    output: Schema.Struct({ a: Schema.String }),
    execute: ({ input }) =>
      Effect.succeed({ a: input.a, extra: 1 } as { a: string }),
  });
  const app = track(
    brick({ services: [service], requestLogging: false, docs: false }),
  );
  const response = await postJson(app, "/api/strictout/go", { a: "x" });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ a: "x" });
  const extra = await postJson(app, "/api/strictout/go", { a: "x", b: 1 });
  expect(extra.status).toBe(400);
});
