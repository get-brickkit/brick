import { expect, it } from "bun:test";
import { Context, Effect, Schema } from "effect";
import * as Brick from "../src";
import { track } from "./helpers";

const METHODS: Brick.HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

it("exposes only the effective action path and method, over HTTP and in OpenAPI", async () => {
  for (const customPath of [false, true]) {
    for (const method of [...METHODS, undefined]) {
      const service = Brick.Service("records");
      service.action({
        name: "get_document",
        method,
        ...(customPath ? { path: "/documents/:name" } : {}),
        input: Schema.Struct({ name: Schema.String, field: Schema.String }),
        output: Schema.String,
        execute: ({ input }) => Effect.succeed(`${input.name}:${input.field}`),
      });
      const effective = method ?? "POST";
      const path = customPath
        ? "/v2/records/documents/CRMDeal"
        : "/v2/records/get_document";
      const app = track(
        Brick.App({
          services: [service],
          prefix: "/v2",
          requestLogging: false,
        }),
      );
      expect(app.definition.routes).toHaveLength(1);
      expect(app.definition.routes[0]).toMatchObject({
        method: effective,
        path: customPath ? "/v2/records/documents/:name" : path,
      });
      for (const requestMethod of METHODS) {
        const queryOnly = requestMethod === "GET" || requestMethod === "DELETE";
        const input: Record<string, string> = customPath
          ? { field: "title" }
          : { name: "CRMDeal", field: "title" };
        const response = await app.handle(
          new Request(
            `http://localhost${path}${queryOnly ? `?${new URLSearchParams(input)}` : ""}`,
            {
              method: requestMethod,
              ...(queryOnly
                ? {}
                : {
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(input),
                  }),
            },
          ),
        );
        expect(response.status).toBe(requestMethod === effective ? 200 : 404);
        if (response.status === 200)
          expect(await response.text()).toBe("CRMDeal:title");
      }
      const spec = await (
        await app.handle(new Request("http://localhost/openapi.json"))
      ).json();
      const specPath = customPath ? "/v2/records/documents/{name}" : path;
      expect(Object.keys(spec.paths)).toEqual([specPath]);
      expect(Object.keys(spec.paths[specPath])).toEqual([
        effective.toLowerCase(),
      ]);
      const operation = spec.paths[specPath][effective.toLowerCase()];
      if (customPath) {
        expect(operation.parameters).toContainEqual({
          name: "name",
          in: "path",
          required: true,
          schema: { type: "string" },
        });
        expect(
          operation.requestBody?.content["application/json"].schema.properties
            .name,
        ).toBeUndefined();
      }
      if (effective === "GET" || effective === "DELETE") {
        expect(operation.requestBody).toBeUndefined();
        expect(operation.parameters).toContainEqual({
          name: "field",
          in: "query",
          required: true,
          schema: { type: "string" },
        });
      } else {
        expect(
          operation.requestBody.content["application/json"].schema.properties
            .field,
        ).toEqual({ type: "string" });
      }
    }
  }
});

it("defaults read-like names to POST without inferring other methods", () => {
  const service = Brick.Service("defaults");
  for (const name of [
    "get_document",
    "list_documents",
    "find_document",
    "read_document",
  ])
    service.action({ name, execute: () => Effect.succeed("ok") });
  const app = track(Brick.App({ services: [service], requestLogging: false }));
  expect(app.definition.routes).toHaveLength(4);
  expect(app.definition.routes.every((route) => route.method === "POST")).toBe(
    true,
  );
});

it("marks a route as authorized when the middleware or a guard protects it, and context when there is a middleware", () => {
  class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}
  const Authenticated = Brick.Middleware({
    provides: Actor,
    error: Brick.Unauthorized,
    resolve: () => Effect.succeed({ id: "u" }),
  });
  const secure = Brick.Service("secure", { middleware: [Authenticated] });
  secure.action({ name: "behind", execute: () => Effect.void });
  secure.action({ name: "open", public: true, execute: () => Effect.void });
  const plain = Brick.Service("plain");
  plain.action({
    name: "guarded",
    guard: () => Effect.void,
    execute: () => Effect.void,
  });
  plain.action({ name: "bare", execute: () => Effect.void });
  const app = track(
    Brick.App({ services: [secure, plain], requestLogging: false }),
  );
  const routes = Object.fromEntries(
    app.definition.routes.map((route) => [
      `${route.service}.${route.action}`,
      route,
    ]),
  );
  expect(routes["secure.behind"]).toMatchObject({
    authorize: true,
    context: true,
  });
  expect(routes["secure.open"]).toMatchObject({
    authorize: false,
    context: true,
  });
  expect(routes["plain.guarded"]).toMatchObject({
    authorize: true,
    context: false,
  });
  expect(routes["plain.bare"]).toMatchObject({
    authorize: false,
    context: false,
  });
});

it("names routes in kebab-case", () => {
  const service = Brick.Service("billing");
  service.action({ name: "importCSV", execute: () => Effect.void });
  const app = track(Brick.App({ services: [service], requestLogging: false }));
  expect(
    app.definition.routes.map(
      (route) => `${route.method} ${route.path} ${route.action}`,
    ),
  ).toEqual(["POST /api/billing/import-csv importCSV"]);
});

it("refuses two actions with the same method and path", () => {
  const service = Brick.Service("billing");
  service.action({ name: "b", path: "/same/:id", execute: () => Effect.void });
  service.action({ name: "a", path: "/same/:key", execute: () => Effect.void });
  expect(() => Brick.App({ services: [service] })).toThrow(
    "Brick: 'billing.b' and 'billing.a' both claim 'POST /api/billing/same/:param'",
  );
});

it("refuses duplicate service names and actions that share a URL segment", () => {
  const a = Brick.Service("same");
  const b = Brick.Service("same");
  expect(() => Brick.App({ services: [a, b] })).toThrow(
    'duplicate service "same"',
  );
  const c = Brick.Service("segments");
  c.action({ name: "importCsv", execute: () => Effect.void });
  c.action({ name: "import-csv", execute: () => Effect.void });
  expect(() => Brick.App({ services: [c] })).toThrow(
    'duplicate name "import-csv"',
  );
});
