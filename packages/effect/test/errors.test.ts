import { expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Cause, Effect, Schema } from "effect";
import {
  BrickError,
  STANDARD_ERRORS,
  ValidationError,
  brick,
  defineService,
  generateOpenApiSpec,
  toErrorResponse,
  toWireError,
} from "../src";
import { asFailure } from "../src/errors";
import {
  ActionExecutionError,
  ValidationError as CoreValidation,
} from "@brickkit/core";
import { postJson, track } from "./helpers";

it("keeps the statuses of core's standard errors", () => {
  expect(
    Object.fromEntries(
      Object.entries(STANDARD_ERRORS).map(([code, { status }]) => [
        code,
        status,
      ]),
    ),
  ).toEqual({
    BAD_REQUEST: 400,
    UNAUTHORIZED: 401,
    FORBIDDEN: 403,
    NOT_FOUND: 404,
    CONFLICT: 409,
    RATE_LIMITED: 429,
    INTERNAL_SERVER_ERROR: 500,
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
        status: 400,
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

for (const scenario of [
  "declared",
  "validation",
  "anonymous",
  "signed-in",
  "unexpected",
] as const) {
  it(`answers the same in-process and over HTTP: ${scenario}`, async () => {
    const service = defineService(`errors_${scenario}`, {
      identity: () =>
        Effect.succeed(scenario === "signed-in" ? { id: "u" } : null),
    });
    const action = service.action({
      name: "fail",
      input: Schema.Struct({ value: Schema.String }),
      errors: { TAKEN: { message: "Taken", status: 409 } },
      authorize: () =>
        Effect.succeed(scenario !== "anonymous" && scenario !== "signed-in"),
      execute: ({ error }) =>
        scenario === "declared"
          ? error.TAKEN()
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
        Effect.flip(action.run(input as never)),
      );
      expect(local).toMatchObject(expected);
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
    execute: ({ error }) => error.CONFLICT("taken", { id: 1 }),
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
  const service = defineService("spec_errors");
  service.action({
    name: "fail",
    authorize: () => Effect.succeed(false),
    errors: {
      FIRST: { status: 409, message: "First" },
      SECOND: { status: 409, message: "Second" },
    },
    execute: () => Effect.void,
  });
  const spec = generateOpenApiSpec({ services: [service] });
  expect(spec.components.schemas.ErrorEnvelope).toBeDefined();
  const responses = spec.paths["/api/spec_errors/fail"].post.responses;
  expect(responses[401]).toBeDefined();
  expect(responses[409].content["application/json"].schema.oneOf).toHaveLength(
    2,
  );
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
      `export { ActionExecutionError, ValidationError } from ${JSON.stringify(join(import.meta.dir, "../../core/src/types"))};`,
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
