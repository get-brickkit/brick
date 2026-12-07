import { expect, it } from "bun:test";
import { Cause, Effect, Schema } from "effect";
import {
  NotFound,
  StorageError,
  StorageUnavailableError,
  toErrorResponse,
  brick,
  defineService,
  resetGlobalRegistry,
  useService,
} from "../src";
import { get, postJson, track } from "./helpers";

class AlreadyShipped extends Schema.TaggedError<AlreadyShipped>()(
  "AlreadyShipped",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}
class OutOfStock extends Schema.TaggedError<OutOfStock>()(
  "OutOfStock",
  { message: Schema.String, sku: Schema.String },
  { httpApiStatus: 422, brickCode: "SOLD_OUT" },
) {}

function app() {
  resetGlobalRegistry();
  const service = defineService("declared");
  const ship = service.action({
    name: "ship",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ tracking: Schema.String }),
    errors: [AlreadyShipped, OutOfStock],
    execute: function* ({ input }) {
      if (input.id === "sent")
        return yield* new AlreadyShipped({ message: "Already shipped" });
      if (input.id === "empty")
        return yield* new OutOfStock({ message: "None left", sku: "a" });
      if (input.id === "missing")
        return yield* new NotFound({ message: "No such order" });
      return { tracking: `trk_${input.id}` };
    },
  });
  return { service, ship, instance: track(brick({ services: [service] })) };
}

it("hands the caller the declared error itself, so it can be matched by tag", async () => {
  const { ship } = app();
  const answer = (id: string) =>
    Effect.runPromise(
      ship.run({ id }).pipe(
        Effect.map((done) => done.tracking),
        Effect.catchTags({
          AlreadyShipped: (error) =>
            Effect.succeed(`shipped: ${error.message}`),
          OutOfStock: (error) => Effect.succeed(`sold out: ${error.sku}`),
          NotFound: () => Effect.succeed("not found"),
        }),
        Effect.catchTag("Forbidden", () => Effect.succeed("no")),
        Effect.catchTag("BadRequest", () => Effect.succeed("bad")),
        Effect.catchTag("Unauthorized", () => Effect.succeed("who")),
        Effect.catchTag("Conflict", () => Effect.succeed("clash")),
        Effect.catchTag("RateLimited", () => Effect.succeed("slow")),
        Effect.catchTag("InternalServerError", () => Effect.succeed("500")),
        Effect.catchTag("ValidationError", () => Effect.succeed("invalid")),
      ),
    );
  expect(await answer("ok")).toBe("trk_ok");
  expect(await answer("sent")).toBe("shipped: Already shipped");
  expect(await answer("empty")).toBe("sold out: a");
  expect(await answer("missing")).toBe("not found");
  expect(await answer(1 as never)).toBe("invalid");
});

it("hands the same errors to a call through useService", async () => {
  const { service } = app();
  const client = useService<{ ship: ReturnType<typeof app>["ship"] }>(service);
  const error = await Effect.runPromise(
    Effect.flip(client.ship({ id: "empty" })),
  );
  expect(error).toBeInstanceOf(OutOfStock);
});

it("lists each declared error with its code and status in the client contract", () => {
  const { instance } = app();
  const [ship] = instance.clientContract().actions;
  expect(ship!.errors).toEqual([
    { code: "ALREADY_SHIPPED", status: 409 },
    { code: "SOLD_OUT", status: 422 },
  ]);
});

it("lists them in OpenAPI and the architecture the dashboard reads", async () => {
  const { instance } = app();
  const spec = await (await get(instance, "/openapi.json")).json();
  const responses = spec.paths["/api/declared/ship"].post.responses;
  expect(
    responses["409"].content["application/json"].schema.oneOf[0].allOf[1],
  ).toEqual({
    type: "object",
    properties: { code: { const: "ALREADY_SHIPPED" }, status: { const: 409 } },
  });
  expect(
    responses["422"].content["application/json"].schema.oneOf[0].allOf[1]
      .properties.code.const,
  ).toBe("SOLD_OUT");
  const architecture = await (await get(instance, "/_brick/services")).json();
  expect(architecture.services[0].actions[0].errors).toEqual([
    { tag: "AlreadyShipped", code: "ALREADY_SHIPPED", status: 409 },
    { tag: "OutOfStock", code: "SOLD_OUT", status: 422 },
  ]);
});

it("answers each over HTTP with its status and wire JSON", async () => {
  const { instance } = app();
  const answer = async (id: string) => {
    const response = await postJson(instance, "/api/declared/ship", { id });
    return [response.status, await response.json()] as const;
  };
  expect(await answer("sent")).toEqual([
    409,
    expect.objectContaining({
      name: "ActionExecutionError",
      code: "ALREADY_SHIPPED",
      message: "Already shipped",
    }),
  ]);
  expect(await answer("empty")).toEqual([
    422,
    expect.objectContaining({ code: "SOLD_OUT", details: { sku: "a" } }),
  ]);
  expect(await answer("missing")).toEqual([
    404,
    expect.objectContaining({ code: "NOT_FOUND" }),
  ]);
});

class MailDown extends Schema.TaggedError<MailDown>()(
  "MailDown",
  { message: Schema.String },
  { httpApiStatus: 502 },
) {}

it("logs a declared 5xx failure as one line, without a stack, since it is an expected outcome", () => {
  const logged: unknown[][] = [];
  const logger = { error: (...args: unknown[]) => void logged.push(args) };
  expect(
    toErrorResponse(Cause.fail(new MailDown({ message: "Resend refused" })), {
      logger,
      requestId: "req_1",
    }),
  ).toMatchObject({ code: "MAIL_DOWN", status: 502 });
  expect(logged).toEqual([
    [
      "Server action error",
      { requestId: "req_1" },
      "MAIL_DOWN (502): Resend refused",
    ],
  ]);
});

it("answers an infrastructure error without declaring it as a 500 with the generic message, and logs it", () => {
  const logged: unknown[][] = [];
  const logger = { error: (...args: unknown[]) => void logged.push(args) };
  for (const error of [
    new StorageError({ message: "disk path /secret is full" }),
    new StorageUnavailableError({ message: "redis down" }),
  ])
    expect(toErrorResponse(Cause.fail(error), { logger })).toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "Internal Server Error",
      status: 500,
    });
  expect(logged).toHaveLength(2);
});

it("lets an action fail with a storage error without declaring it", async () => {
  resetGlobalRegistry();
  const service = defineService("infra");
  service.action({
    name: "put",
    execute: () =>
      Effect.fail(new StorageError({ message: "disk path /secret" })),
  });
  const instance = track(brick({ services: [service] }));
  const response = await postJson(instance, "/api/infra/put", {});
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({
    code: "INTERNAL_SERVER_ERROR",
    message: "Internal Server Error",
  });
});
