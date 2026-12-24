import { expect, it, spyOn } from "bun:test";
import { Context, Effect, Schema } from "effect";
import * as Brick from "../src";
import { get, postJson, track } from "./helpers";

it("runs an action in-process: validates the input, maps declared errors, returns the output", async () => {
  class DivisionByZero extends Schema.TaggedError<DivisionByZero>()(
    "DivisionByZero",
    { message: Schema.String },
    { httpApiStatus: 400 },
  ) {}
  const math = Brick.Service("math");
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
  expect(invalid).toBeInstanceOf(Brick.ValidationError);
  expect((invalid as Brick.ValidationError).errors).toEqual([
    { path: "/a", message: expect.any(String) },
  ]);

  const declared = await Effect.runPromise(
    Effect.flip(divide.run({ a: 1, b: 0 })),
  );
  expect(declared).toBeInstanceOf(DivisionByZero);
  expect(Brick.toWireError(declared)).toMatchObject({
    code: "DIVISION_BY_ZERO",
    status: 400,
    message: "Cannot divide by zero",
  });
});

it("checks the output: a mismatch is a 500 validation error without its details", async () => {
  const service = Brick.Service("outputs");
  const bad = service.action({
    name: "bad",
    output: Schema.Struct({ id: Schema.String }),
    execute: () => Effect.succeed({ id: 1 as unknown as string }),
  });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const failure = await Effect.runPromise(Effect.flip(bad.run()));
    expect(failure).toBeInstanceOf(Brick.ValidationError);
    expect(failure).toMatchObject({ status: 500 });
    const response = await postJson(
      track(Brick.App({ services: [service], requestLogging: false })),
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
  const service = Brick.Service("pair", {
    middleware: [
      Brick.Middleware({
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
  const service = Brick.Service("strictout");
  service.action({
    name: "go",
    strict: true,
    input: Schema.Struct({ a: Schema.String }),
    output: Schema.Struct({ a: Schema.String }),
    execute: ({ input }) =>
      Effect.succeed({ a: input.a, extra: 1 } as { a: string }),
  });
  const app = track(
    Brick.App({ services: [service], requestLogging: false, docs: false }),
  );
  const response = await postJson(app, "/api/strictout/go", { a: "x" });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ a: "x" });
  const extra = await postJson(app, "/api/strictout/go", { a: "x", b: 1 });
  expect(extra.status).toBe(400);
});

it("an input with no fields takes only an empty object, as one with fields refuses undeclared keys", async () => {
  const service = Brick.Service("empties");
  const echo = (name: string, options = {}) =>
    service.action({
      name,
      input: Schema.Struct({}),
      output: Schema.Unknown,
      execute: ({ input }) => Effect.succeed(input),
      ...options,
    });
  const strict = echo("strict");
  echo("read", { method: "GET" });
  echo("loose", { strict: false });
  const app = track(Brick.App({ services: [service], requestLogging: false }));

  for (const body of [undefined, {}]) {
    const response = await postJson(app, "/api/empties/strict", body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
  }
  const extra = await postJson(app, "/api/empties/strict", { admin: true });
  expect(extra.status).toBe(400);
  expect((await extra.json()).errors).toEqual([
    { path: "/admin", message: "Unexpected property" },
  ]);
  for (const body of ["x", [1], 5])
    expect((await postJson(app, "/api/empties/strict", body)).status).toBe(400);
  expect((await get(app, "/api/empties/read?admin=true")).status).toBe(400);
  expect((await get(app, "/api/empties/read")).status).toBe(200);
  expect(
    await Effect.runPromise(Effect.flip(strict.run({ admin: true } as {}))),
  ).toMatchObject({ status: 400 });

  const loose = await postJson(app, "/api/empties/loose", { admin: true });
  expect(loose.status).toBe(200);
  expect(await loose.json()).toEqual({});

  const { paths } = Brick.generateOpenApiSpec({ services: [service] });
  expect(
    paths["/api/empties/strict"].post.requestBody.content["application/json"]
      .schema,
  ).toEqual({ type: "object", properties: {}, additionalProperties: false });
});

it("answers with the action's `status` on success, and documents it in OpenAPI", async () => {
  const service = Brick.Service("statuses");
  service.action({
    name: "create",
    status: 201,
    output: Schema.Struct({ id: Schema.String }),
    execute: () => Effect.succeed({ id: "a" }),
  });
  service.action({
    name: "plain",
    execute: () => Effect.succeed({ id: "a" }),
  });
  service.action({
    name: "accepted",
    status: 202,
    execute: () => Effect.void,
  });
  service.action({
    name: "gone",
    status: 201,
    execute: () => Effect.fail(new Brick.Forbidden({ message: "no" })),
  });
  const app = track(Brick.App({ services: [service], requestLogging: false }));

  const created = await postJson(app, "/api/statuses/create");
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({ id: "a" });
  expect((await postJson(app, "/api/statuses/plain")).status).toBe(200);
  expect((await postJson(app, "/api/statuses/accepted")).status).toBe(202);
  // A failure keeps its own status.
  expect((await postJson(app, "/api/statuses/gone")).status).toBe(403);

  const paths = Brick.generateOpenApiSpec({ services: [service] }).paths;
  const responses = (name: string) =>
    Object.keys(paths[`/api/statuses/${name}`].post.responses);
  expect(responses("create")).toContain("201");
  expect(responses("create")).not.toContain("200");
  expect(responses("plain")).toContain("200");
  expect(
    paths["/api/statuses/create"].post.responses["201"].content,
  ).toBeDefined();
});

it("rejects a `status` that is not a success status", () => {
  const service = Brick.Service("badstatus");
  for (const status of [200.5, 301, 404, 100])
    expect(() =>
      service.action({ name: "x", status, execute: () => Effect.void }),
    ).toThrow(/status/);
});

it("answers a Response the action returns as it is, whatever `status` says, and documents no body for 204", async () => {
  const service = Brick.Service("responses");
  for (const status of [201, 204, 205] as const)
    service.action({
      name: `s${status}`,
      status,
      execute: () =>
        Effect.succeed(
          new Response("raw", { status: 207, headers: { "x-raw": "1" } }),
        ),
    });
  service.action({
    name: "nobody",
    status: 204,
    output: Schema.Struct({ id: Schema.String }),
    execute: () => Effect.succeed({ id: "a" }),
  });
  const app = track(Brick.App({ services: [service], requestLogging: false }));
  for (const status of [201, 204, 205]) {
    const response = await postJson(app, `/api/responses/s${status}`);
    expect(response.status).toBe(207);
    expect(response.headers.get("x-raw")).toBe("1");
    expect(await response.text()).toBe("raw");
  }
  const empty = await postJson(app, "/api/responses/nobody");
  expect(empty.status).toBe(204);
  expect(await empty.text()).toBe("");
  const paths = Brick.generateOpenApiSpec({ services: [service] }).paths;
  expect(paths["/api/responses/nobody"].post.responses["204"].content).toBe(
    undefined,
  );
});
