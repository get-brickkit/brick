import { expect, it } from "bun:test";
import { Context, Effect, Schema } from "effect";
import * as Brick from "../src";

class SlugExists extends Schema.TaggedError<SlugExists>()(
  "SlugExists",
  { message: Schema.String },
  { httpApiStatus: 409, description: "Slug is already taken" },
) {}
class Boom extends Schema.TaggedError<Boom>()(
  "Boom",
  { message: Schema.String },
  { httpApiStatus: 500, brickCode: "INTERNAL_SERVER_ERROR" },
) {}
class Invalid extends Schema.TaggedError<Invalid>()(
  "Invalid",
  { message: Schema.String },
  { httpApiStatus: 400, brickCode: "VALIDATION_FAILED" },
) {}
class SignIn extends Schema.TaggedError<SignIn>()(
  "SignIn",
  { message: Schema.String },
  { httpApiStatus: 401, brickCode: "UNAUTHORIZED" },
) {}
class NoPermission extends Schema.TaggedError<NoPermission>()(
  "NoPermission",
  { message: Schema.String },
  { httpApiStatus: 403, brickCode: "FORBIDDEN" },
) {}
class OtherFailure extends Schema.TaggedError<OtherFailure>()(
  "OtherFailure",
  { message: Schema.String },
  { httpApiStatus: 500 },
) {}

it("generates a complete OpenAPI 3.1 document from the services", () => {
  const pages = Brick.Service("pages");
  pages.action({
    name: "createPage",
    description: "Create a new page",
    tags: ["content", "pages"],
    input: Schema.Struct({
      title: Schema.String.annotate({ description: "Page title" }),
      slug: Schema.String.check(Schema.isMinLength(3)),
      isPublic: Schema.optional(Schema.Boolean),
    }),
    output: Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      slug: Schema.String,
    }),
    errors: [SlugExists],
    guard: () => Effect.void,
    execute: ({ input }) =>
      Effect.succeed({ id: "p_1", title: input.title, slug: input.slug }),
  });
  pages.action({
    name: "getPage",
    method: "GET",
    description: "Get page by id",
    input: Schema.Struct({
      id: Schema.String.annotate({ description: "Target page ID" }),
    }),
    output: Schema.Struct({ id: Schema.String, title: Schema.String }),
    execute: ({ input }) => Effect.succeed({ id: input.id, title: "Test" }),
  });

  const spec = Brick.generateOpenApiSpec({
    title: "Pages Publishing Mesh",
    version: "1.2.0",
    description: "Production API specification",
    services: [pages],
  });
  expect(spec.openapi).toBe("3.1.0");
  expect(spec.info).toEqual({
    title: "Pages Publishing Mesh",
    version: "1.2.0",
    description: "Production API specification",
  });
  expect(spec.tags.some((tag: any) => tag.name === "pages")).toBe(true);

  const create = spec.paths["/api/pages/create-page"].post;
  expect(create.operationId).toBe("pages_createPage_post");
  expect(create.tags).toEqual(["pages", "content"]);
  expect(create.summary).toBe("pages.createPage");
  expect(create.description).toBe("Create a new page");
  expect(create.requestBody.required).toBe(true);
  const body = create.requestBody.content["application/json"].schema;
  expect(body.properties.title).toMatchObject({
    type: "string",
    description: "Page title",
  });
  // Effect halves isMinLength(3): it counts UTF-16 units, JSON Schema counts code points.
  expect(body.properties.slug.minLength).toBe(2);
  expect(body.required).toEqual(["title", "slug"]);
  expect(
    create.responses["200"].content["application/json"].schema.properties.id,
  ).toBeDefined();
  expect(create.responses["400"]).toBeDefined();
  expect(create.responses["403"]).toBeDefined();
  expect(create.responses["409"].description).toBe("Slug is already taken");
  expect(create.responses["500"]).toBeDefined();
  expect(create.security).toEqual([{ bearerAuth: [] }]);
  expect(spec.components.securitySchemes.bearerAuth).toMatchObject({
    type: "http",
    scheme: "bearer",
  });

  const read = spec.paths["/api/pages/get-page"];
  expect(read.post).toBeUndefined();
  expect(read.get.operationId).toBe("pages_getPage_get");
  expect(read.get.parameters).toEqual([
    {
      name: "id",
      in: "query",
      required: true,
      schema: { type: "string", description: "Target page ID" },
    },
  ]);
});

it("handles actions without inputs, outputs or authorization", () => {
  const system = Brick.Service("system");
  system.action({
    name: "ping",
    execute: () => Effect.succeed({ status: "ok" }),
  });
  const spec = Brick.generateOpenApiSpec({ services: [system] });
  const ping = spec.paths["/api/system/ping"].post;
  expect(ping.requestBody).toBeUndefined();
  expect(ping.security).toBeUndefined();
  expect(ping.responses["200"]).toEqual({ description: "Successful response" });
  expect(spec.components.schemas.ErrorEnvelope).toBeDefined();
  expect(spec.components.securitySchemes).toBeUndefined();
});

it("marks an action behind the middleware, or with a guard, as secured, and a public one as not", () => {
  class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}
  const Authenticated = Brick.Middleware({
    provides: Actor,
    error: Brick.Unauthorized,
    resolve: () => Effect.succeed({ id: "u" }),
  });
  const secure = Brick.Service("secure", { middleware: [Authenticated] });
  secure.action({ name: "behind", execute: () => Effect.succeed("ok") });
  secure.action({
    name: "open",
    public: true,
    execute: () => Effect.succeed("ok"),
  });
  const plain = Brick.Service("plain");
  plain.action({
    name: "guarded",
    guard: () => Effect.void,
    execute: () => Effect.succeed("ok"),
  });
  plain.action({ name: "bare", execute: () => Effect.succeed("ok") });
  const spec = Brick.generateOpenApiSpec({ services: [secure, plain] });
  const security = (path: string) => spec.paths[path].post.security;
  expect(security("/api/secure/behind")).toEqual([{ bearerAuth: [] }]);
  expect(security("/api/secure/open")).toBeUndefined();
  expect(security("/api/plain/guarded")).toEqual([{ bearerAuth: [] }]);
  expect(security("/api/plain/bare")).toBeUndefined();
});

it("deduplicates declared and framework errors with the same code and status", () => {
  const service = Brick.Service("overrides");
  service.action({
    name: "fail",
    input: Schema.Struct({ value: Schema.String }),
    output: Schema.String,
    guard: () => Effect.fail(new Brick.Forbidden({ message: "no" })),
    errors: [Boom, Invalid, SignIn, NoPermission, OtherFailure],
    execute: () => Effect.succeed("ok"),
  });
  const responses = Brick.generateOpenApiSpec({ services: [service] }).paths[
    "/api/overrides/fail"
  ].post.responses;
  for (const [status, code] of [
    [400, "VALIDATION_FAILED"],
    [401, "UNAUTHORIZED"],
    [403, "FORBIDDEN"],
    [500, "INTERNAL_SERVER_ERROR"],
  ] as const) {
    const alternatives =
      responses[status].content["application/json"].schema.oneOf;
    expect(
      alternatives.filter(
        (schema: any) =>
          schema.allOf[1].properties.code.const === code &&
          schema.allOf[1].properties.status.const === status,
      ),
    ).toHaveLength(1);
  }
  expect(responses[500].content["application/json"].schema.oneOf).toHaveLength(
    3,
  );
});

it("moves named schemas to components and points refs at them", () => {
  class Deal extends Schema.Class<Deal>("Deal")({
    id: Schema.String,
    amount: Schema.Int,
  }) {}
  const service = Brick.Service("deals");
  service.action({
    name: "create",
    input: Deal,
    output: Schema.Struct({ deal: Deal }),
    execute: ({ input }) => Effect.succeed({ deal: input }),
  });
  service.action({
    name: "list",
    method: "GET",
    input: Deal,
    execute: () => Effect.void,
  });
  const spec = Brick.generateOpenApiSpec({ services: [service] });
  expect(JSON.stringify(spec)).not.toContain("$defs");
  expect(spec.components.schemas.DealEncoded.properties.id).toEqual({
    type: "string",
  });
  expect(
    spec.paths["/api/deals/create"].post.requestBody.content["application/json"]
      .schema,
  ).toEqual({
    $ref: "#/components/schemas/DealEncoded",
    unevaluatedProperties: false,
  });
  expect(
    spec.paths["/api/deals/list"].get.parameters.map((p: any) => p.name),
  ).toEqual(["id", "amount"]);
});

it("keeps two different schemas that share an identifier apart", () => {
  const service = Brick.Service("things");
  service.action({
    name: "one",
    output: Schema.Struct({ a: Schema.String }).annotate({
      identifier: "Thing",
    }),
    execute: () => Effect.succeed({ a: "x" }),
  });
  service.action({
    name: "two",
    output: Schema.Struct({ b: Schema.Number }).annotate({
      identifier: "Thing",
    }),
    execute: () => Effect.succeed({ b: 1 }),
  });
  const spec = Brick.generateOpenApiSpec({ services: [service] });
  const shape = (name: string) =>
    spec.paths[`/api/things/${name}`].post.responses["200"].content[
      "application/json"
    ].schema;
  const resolve = (schema: any) =>
    schema.$ref
      ? spec.components.schemas[String(schema.$ref).split("/").pop()!]
      : schema;
  expect(Object.keys(resolve(shape("one")).properties)).toEqual(["a"]);
  expect(Object.keys(resolve(shape("two")).properties)).toEqual(["b"]);
});

it("does not let a schema called ErrorEnvelope replace the error envelope", () => {
  const service = Brick.Service("things");
  service.action({
    name: "one",
    output: Schema.Struct({ a: Schema.String }).annotate({
      identifier: "ErrorEnvelope",
    }),
    execute: () => Effect.succeed({ a: "x" }),
  });
  const spec = Brick.generateOpenApiSpec({ services: [service] });
  const ref = spec.paths["/api/things/one"].post.responses["200"].content[
    "application/json"
  ].schema.$ref as string;
  expect(
    spec.components.schemas[ref.split("/").pop()!].properties.a,
  ).toBeDefined();
  expect(spec.components.schemas.ErrorEnvelope.properties.code).toBeDefined();
});

it("describes Schema.Json and Schema.MutableJson as a recursive JSON value, not as anything", () => {
  const service = Brick.Service("things");
  const Input = Schema.Struct({
    data: Schema.Json,
    mutable: Schema.optional(Schema.MutableJson),
  });
  service.action({
    name: "one",
    input: Input,
    output: Schema.Json,
    execute: () => Effect.succeed(null),
  });
  const spec = Brick.generateOpenApiSpec({ services: [service] });
  const operation = spec.paths["/api/things/one"].post;
  const schemas = spec.components.schemas;
  expect(schemas.Json).toEqual({
    anyOf: [
      { type: "null" },
      { type: "boolean" },
      { type: "number" },
      { type: "string" },
      { type: "array", items: { $ref: "#/components/schemas/Json" } },
      {
        type: "object",
        additionalProperties: { $ref: "#/components/schemas/Json" },
      },
    ],
  });
  const body = operation.requestBody.content["application/json"].schema;
  const input = body.$ref ? schemas[body.$ref.split("/").pop()!] : body;
  expect(input.properties.data).toEqual({ $ref: "#/components/schemas/Json" });
  expect(input.properties.mutable).toEqual({
    $ref: "#/components/schemas/Json",
  });
});

it("closes a request body the way `strict` refuses extra keys", () => {
  const service = Brick.Service("orders");
  const Meta = Schema.Struct({ a: Schema.String });
  const Named = Schema.Struct({ title: Schema.String }).annotate({
    identifier: "NewOrder",
  });
  const input = Schema.Struct({ title: Schema.String, meta: Meta });
  service.action({ name: "root", input, execute: () => Effect.void });
  service.action({
    name: "deep",
    strict: "deep",
    input,
    execute: () => Effect.void,
  });
  service.action({
    name: "loose",
    strict: false,
    input,
    execute: () => Effect.void,
  });
  service.action({ name: "named", input: Named, execute: () => Effect.void });
  const spec = Brick.generateOpenApiSpec({ services: [service] });
  const body = (name: string) =>
    spec.paths[`/api/orders/${name}`].post.requestBody.content[
      "application/json"
    ].schema;
  const closed = (schema: any) => [
    schema.additionalProperties,
    schema.properties.meta?.additionalProperties,
  ];
  // `true` refuses extra keys at the root only; nested ones are dropped.
  expect(closed(body("root"))).toEqual([false, true]);
  expect(closed(body("deep"))).toEqual([false, false]);
  expect(closed(body("loose"))).toEqual([true, true]);
  // A named schema may describe an output too: the body closes it where it points at it.
  expect(body("named")).toEqual({
    $ref: "#/components/schemas/NewOrder",
    unevaluatedProperties: false,
  });
  expect(spec.components.schemas.NewOrder.additionalProperties).toBe(true);
});

it("names components with the characters OpenAPI allows, and keeps their references", () => {
  const named = (identifier: string, field: string) =>
    Schema.Struct({ [field]: Schema.String }).annotate({ identifier });
  const service = Brick.Service("names");
  service.action({
    name: "get",
    public: true,
    output: Schema.Struct({
      a: named("Order line", "a"),
      b: named("Order_line", "b"),
      c: named("50%/ü~", "c"),
      d: named("Plain.name-1", "d"),
    }),
    execute: () => Effect.succeed({} as never),
  });
  const spec: any = Brick.generateOpenApiSpec({ services: [service] });
  const names = Object.keys(spec.components.schemas);
  for (const name of names) expect(name).toMatch(/^[a-zA-Z0-9._-]+$/);
  expect(names).toContain("Plain.name-1");
  const refs = [...JSON.stringify(spec).matchAll(/"\$ref":"([^"]+)"/g)].map(
    ([, ref]) => ref!.replace("#/components/schemas/", ""),
  );
  for (const ref of refs) expect(names).toContain(ref);
  // Each field still points at its own schema.
  for (const field of ["a", "b", "c", "d"])
    expect(
      Object.values<any>(spec.components.schemas).filter(
        ({ properties }) => Object.keys(properties ?? {}).join() === field,
      ),
    ).toHaveLength(1);
});
