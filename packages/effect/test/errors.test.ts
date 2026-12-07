import { expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Cause, Context, Effect, Schema } from "effect";
import {
  BadRequest,
  BrickError,
  Conflict,
  Forbidden,
  InternalServerError,
  NotFound,
  RateLimited,
  Unauthorized,
  ValidationError,
  brick,
  defineService,
  generateOpenApiSpec,
  middleware,
  toErrorResponse,
  toWireError,
} from "../src";
import { asFailure, checkErrorClasses } from "../src/errors";
import {
  ActionExecutionError,
  ValidationError as CoreValidation,
} from "./classic-errors";
import { postJson, track } from "./helpers";

class Taken extends Schema.TaggedError<Taken>()(
  "Taken",
  { message: Schema.String, details: Schema.optional(Schema.Unknown) },
  { httpApiStatus: 409 },
) {}
class AlreadyShipped extends Schema.TaggedError<AlreadyShipped>()(
  "AlreadyShipped",
  { message: Schema.String, orderId: Schema.String, carrier: Schema.String },
  { httpApiStatus: 409 },
) {}
class OutOfStock extends Schema.TaggedError<OutOfStock>()(
  "OutOfStock",
  { message: Schema.String },
  { httpApiStatus: 422, brickCode: "SOLD_OUT" },
) {}
class HTTPTimeout extends Schema.TaggedError<HTTPTimeout>()(
  "HTTPTimeout",
  { message: Schema.String },
  { httpApiStatus: 504 },
) {}

it("answers each standard error with core's code, status and default message", () => {
  const answers = Object.fromEntries(
    [
      new BadRequest(),
      new Unauthorized(),
      new Forbidden(),
      new NotFound(),
      new Conflict(),
      new RateLimited(),
      new InternalServerError(),
    ].map((error) => {
      const { code, status, message } = toWireError(error);
      return [code, { status, message }];
    }),
  );
  expect(answers).toEqual({
    BAD_REQUEST: { status: 400, message: "Bad Request" },
    UNAUTHORIZED: { status: 401, message: "Unauthorized" },
    FORBIDDEN: { status: 403, message: "Forbidden" },
    NOT_FOUND: { status: 404, message: "Not Found" },
    CONFLICT: { status: 409, message: "Conflict" },
    RATE_LIMITED: { status: 429, message: "Too Many Requests" },
    INTERNAL_SERVER_ERROR: { status: 500, message: "Internal Server Error" },
  });
});

it("writes failures as wire errors", () => {
  expect(
    toWireError(
      new BrickError({
        code: "TAKEN",
        message: "Taken",
        status: 409,
        details: { id: 1 },
      }),
    ),
  ).toEqual({
    name: "ActionExecutionError",
    code: "TAKEN",
    message: "Taken",
    status: 409,
    details: { id: 1 },
  });
  expect(
    toWireError(
      new ValidationError({
        message: "bad",
        errors: [{ path: "/a", message: "m" }],
      }),
    ),
  ).toEqual({
    name: "ValidationError",
    code: "VALIDATION_FAILED",
    message: "bad",
    status: 400,
    errors: [{ path: "/a", message: "m" }],
  });
});

it("answers a declared error with its annotation's status and the code of its tag", () => {
  expect(
    toWireError(new Taken({ message: "Taken", details: { id: 1 } })),
  ).toEqual({
    name: "ActionExecutionError",
    code: "TAKEN",
    message: "Taken",
    status: 409,
    details: { id: 1 },
  });
  // The code is the tag in SCREAMING_SNAKE_CASE, acronyms kept whole.
  expect(toWireError(new HTTPTimeout({ message: "slow" }))).toMatchObject({
    code: "HTTP_TIMEOUT",
    status: 504,
  });
  expect(
    toWireError(
      new AlreadyShipped({ message: "x", orderId: "o", carrier: "c" }),
    ).code,
  ).toBe("ALREADY_SHIPPED");
});

it("lets brickCode override the code", () => {
  expect(toWireError(new OutOfStock({ message: "none left" }))).toMatchObject({
    code: "SOLD_OUT",
    status: 422,
  });
});

it("takes details from the error's fields when it has no details field", () => {
  expect(
    toWireError(
      new AlreadyShipped({ message: "sent", orderId: "o1", carrier: "UPS" }),
    ),
  ).toEqual({
    name: "ActionExecutionError",
    code: "ALREADY_SHIPPED",
    message: "sent",
    status: 409,
    details: { orderId: "o1", carrier: "UPS" },
  });
  expect(
    toWireError(new OutOfStock({ message: "none" })).details,
  ).toBeUndefined();
});

it("refuses a declared class that answers with no valid status or twice", () => {
  class NoStatus extends Schema.TaggedError<NoStatus>()("NoStatus", {
    message: Schema.String,
  }) {}
  class Teapot extends Schema.TaggedError<Teapot>()(
    "Teapot",
    { message: Schema.String },
    { httpApiStatus: 200 },
  ) {}
  expect(() => checkErrorClasses("a", [Taken, OutOfStock])).not.toThrow();
  expect(() => checkErrorClasses("a", [NoStatus])).toThrow(
    /NoStatus.*httpApiStatus/,
  );
  expect(() => checkErrorClasses("a", [Teapot])).toThrow(/httpApiStatus/);
  expect(() => checkErrorClasses("a", [Taken, Taken])).toThrow(/twice/);
  const service = defineService("errors_declared_twice");
  expect(() =>
    service.action({
      name: "bad",
      errors: [NoStatus],
      execute: () => Effect.void,
    }),
  ).toThrow(/NoStatus/);
});

for (const scenario of [
  "declared",
  "validation",
  "anonymous",
  "signed-in",
  "unexpected",
] as const) {
  it(`answers the same in-process and over HTTP: ${scenario}`, async () => {
    class Actor extends Context.Service<Actor, { id: string }>()(
      "test/Actor",
    ) {}
    const service = defineService(`errors_${scenario}`, {
      middleware: [
        middleware({
          provides: Actor,
          resolve: () =>
            scenario === "anonymous"
              ? Effect.fail(new Unauthorized({ message: "Unauthorized" }))
              : Effect.succeed({ id: "u" }),
        }),
      ],
    });
    const action = service.action({
      name: "fail",
      input: Schema.Struct({ value: Schema.String }),
      errors: [Taken],
      guard: () =>
        scenario === "signed-in"
          ? Effect.fail(new Forbidden({ message: "Forbidden" }))
          : Effect.void,
      execute: () =>
        scenario === "declared"
          ? Effect.fail(new Taken({ message: "Taken" }))
          : Effect.die(new Error("private database password")),
    });
    const input = { value: scenario === "validation" ? 1 : "ok" };
    const expected =
      scenario === "declared"
        ? { code: "TAKEN", status: 409 }
        : scenario === "validation"
          ? { code: "VALIDATION_FAILED", status: 400 }
          : scenario === "anonymous"
            ? { code: "UNAUTHORIZED", status: 401 }
            : scenario === "signed-in"
              ? { code: "FORBIDDEN", status: 403 }
              : { code: "INTERNAL_SERVER_ERROR", status: 500 };
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const local = await Effect.runPromise(
        Effect.flip(action.run(input as never)) as Effect.Effect<unknown>,
      );
      expect(toWireError(local as never)).toMatchObject(expected);
      const response = await postJson(
        track(brick({ services: [service], requestLogging: false })),
        `/api/${service.name}/fail`,
        input,
        { "x-request-id": "test-request" },
      );
      const envelope = await response.json();
      expect(response.status).toBe(expected.status);
      expect(envelope).toMatchObject({
        ...expected,
        requestId: "test-request",
      });
      if (scenario === "unexpected") {
        expect(JSON.stringify(envelope)).not.toContain(
          "private database password",
        );
        expect(log.mock.calls.flat().join(" ")).toContain(
          "private database password",
        );
      }
    } finally {
      log.mockRestore();
    }
  });
}

it("answers a defect, or a failure it does not know, as a 500 and logs the cause", () => {
  const logged: unknown[][] = [];
  const logger = { error: (...args: unknown[]) => void logged.push(args) };
  for (const cause of [
    Cause.die(new Error("private defect")),
    Cause.fail(new Error("private failure")),
    Cause.fail("a string"),
  ]) {
    expect(toErrorResponse(cause, { logger, requestId: "r1" })).toEqual({
      name: "InternalServerError",
      code: "INTERNAL_SERVER_ERROR",
      message: "Internal Server Error",
      status: 500,
      requestId: "r1",
    });
  }
  expect(logged).toHaveLength(3);
  expect(String(logged[0]!.at(-1))).toContain("private defect");
});

it("carries details on a declared error and keeps the cause out of the body", async () => {
  const service = defineService("details");
  service.action({
    name: "conflict",
    execute: () =>
      Effect.fail(new Conflict({ message: "taken", details: { id: 1 } })),
  });
  const response = await postJson(
    track(brick({ services: [service], requestLogging: false })),
    "/api/details/conflict",
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    name: "ActionExecutionError",
    code: "CONFLICT",
    message: "taken",
    details: { id: 1 },
  });
});

it("does not echo a rejected input value in the 400 body", async () => {
  const SECRET = "hunter2-SECRET-9f3a";
  const service = defineService("auth");
  service.action({
    name: "login",
    input: Schema.Struct({
      password: Schema.String.check(Schema.isMinLength(64)),
    }),
    execute: () => Effect.succeed({ ok: true }),
  });
  const response = await postJson(
    track(brick({ services: [service], requestLogging: false })),
    "/api/auth/login",
    { password: SECRET },
  );
  expect(response.status).toBe(400);
  const body = await response.json();
  expect(body.errors).toEqual([
    { path: "/password", message: expect.any(String) },
  ]);
  expect(JSON.stringify(body)).not.toContain(SECRET);
});

it("groups declared errors in OpenAPI under shared envelopes", () => {
  class First extends Schema.TaggedError<First>()(
    "First",
    { message: Schema.String },
    { httpApiStatus: 409 },
  ) {}
  class Second extends Schema.TaggedError<Second>()(
    "Second",
    { message: Schema.String },
    { httpApiStatus: 409 },
  ) {}
  const service = defineService("spec_errors");
  service.action({
    name: "fail",
    guard: () => Effect.fail(new Forbidden({ message: "no" })),
    errors: [First, Second],
    execute: () => Effect.void,
  });
  const spec = generateOpenApiSpec({ services: [service] });
  expect(spec.components.schemas.ErrorEnvelope).toBeDefined();
  const responses = spec.paths["/api/spec_errors/fail"].post.responses;
  expect(responses[401]).toBeDefined();
  expect(responses[409].content["application/json"].schema.oneOf).toHaveLength(
    2,
  );
  // Each declared error is listed with its code and status.
  expect(
    responses[409].content["application/json"].schema.oneOf.map(
      (one: any) => one.allOf[1].properties.code.const,
    ),
  ).toEqual(["FIRST", "SECOND"]);
});

it("recognises core's errors by their class and shape, and nothing else", () => {
  expect(
    asFailure(new ActionExecutionError("A", "m", 409, { x: 1 })),
  ).toMatchObject({
    _tag: "BrickError",
    code: "A",
    status: 409,
    details: { x: 1 },
  });
  expect(
    asFailure(new CoreValidation("bad", [{ path: "/a", message: "m" }], 500)),
  ).toMatchObject({
    _tag: "ValidationError",
    status: 500,
    errors: [{ path: "/a" }],
  });
  const own = new BrickError({ code: "A", message: "m", status: 400 });
  expect(asFailure(own)).toBe(own);
  const core = new ActionExecutionError("A", "m", 400);
  for (const value of [
    Object.assign(new Error("m"), { status: 404, code: "A" }),
    Object.assign(new Error("m"), { status: 404 }),
    { name: "ActionExecutionError", code: "A", message: "m", status: 404 },
    Object.assign(new ActionExecutionError("A", "m", 400), { status: 404.5 }),
    Object.assign(new ActionExecutionError("A", "m", 400), { status: 200 }),
    Object.assign(new ActionExecutionError("A", "m", 400), { code: 5 }),
    Object.assign(new CoreValidation("bad"), { errors: [{ path: 1 }] }),
    Object.assign(core, { message: undefined }),
    "string",
    null,
    undefined,
  ])
    expect(asFailure(value)).toBeUndefined();
});

it("recognises core's errors in a minified bundle, where class names are renamed", async () => {
  const dir = mkdtempSync(join(import.meta.dir, ".minified-"));
  try {
    const entry = join(dir, "app.ts");
    writeFileSync(
      entry,
      `export { ActionExecutionError, ValidationError } from ${JSON.stringify(join(import.meta.dir, "classic-errors"))};`,
    );
    const built = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      minify: true,
      outdir: dir,
      naming: "bundle.js",
    });
    expect(built.success).toBe(true);
    const bundle = await import(join(dir, "bundle.js"));
    // The bundle's classes are not the test's own, and minified to other names.
    expect(bundle.ActionExecutionError).not.toBe(ActionExecutionError);
    expect(bundle.ActionExecutionError.name).not.toBe("ActionExecutionError");
    expect(
      asFailure(new bundle.ActionExecutionError("A", "m", 409, { x: 1 })),
    ).toMatchObject({ _tag: "BrickError", code: "A", status: 409 });
    expect(
      asFailure(
        new bundle.ValidationError("bad", [{ path: "/a", message: "m" }]),
      ),
    ).toMatchObject({ _tag: "ValidationError", status: 400 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
