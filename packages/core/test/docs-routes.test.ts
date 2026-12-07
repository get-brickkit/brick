import { describe, expect, it, spyOn } from "bun:test";
import { Effect, Schema } from "effect";
import {
  brick,
  defineService,
  requestLoggingPlugin,
  spanStore,
  traceRoute,
  type BrickOptions,
} from "../src";
import { get, postJson, track } from "./helpers";

class Boom extends Schema.TaggedError<Boom>()(
  "Boom",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}

function makeService() {
  const svc = defineService("items");
  svc.action({
    name: "listItems",
    method: "GET",
    output: Schema.Struct({ items: Schema.Array(Schema.String) }),
    execute: () => Effect.succeed({ items: ["a"] }),
  });
  svc.action({
    name: "boom",
    errors: [Boom],
    execute: () => Effect.fail(new Boom({ message: "kaput" })),
  });
  return svc;
}

describe("request logging", () => {
  it("logs `METHOD path → status`, and keeps mapped errors", async () => {
    const lines: string[] = [];
    const app = track(
      brick({
        services: [makeService()],
        requestLogging: { logger: (message) => lines.push(message) },
      }),
    );
    expect((await get(app, "/api/items/list-items")).status).toBe(200);
    expect((await postJson(app, "/api/items/boom")).status).toBe(422);
    expect((await get(app, "/nope")).status).toBe(404);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^GET \/api\/items\/list-items → 200 \(\d+ms\)$/);
    expect(lines[1]).toMatch(/^POST \/api\/items\/boom → 422 \(\d+ms\)$/);
    expect(lines[2]).toMatch(/^GET \/nope → 404 \(\d+ms\)$/);
  });

  it("emits nothing when requestLogging is false or disabled by its options", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const lines: string[] = [];
    try {
      const quiet = track(
        brick({ services: [makeService()], requestLogging: false }),
      );
      expect((await get(quiet, "/api/items/list-items")).status).toBe(200);
      const disabled = track(
        brick({
          services: [],
          requestLogging: {
            enabled: false,
            logger: (line) => lines.push(line),
          },
        }),
      );
      expect((await get(disabled, "/_health")).status).toBe(200);
      expect(log).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it("wraps a fetch handler of your own with requestLoggingPlugin", async () => {
    const lines: string[] = [];
    const log = requestLoggingPlugin({ logger: (line) => lines.push(line) });
    const handler = log(
      (_request: Request) => new Response("no", { status: 403 }),
    );
    expect((await handler(new Request("http://localhost/raw"))).status).toBe(
      403,
    );
    const broken = log((_request: Request): Response => {
      throw new Error("kaput");
    });
    await expect(broken(new Request("http://localhost/boom"))).rejects.toThrow(
      "kaput",
    );
    expect(lines[0]).toMatch(/^GET \/raw → 403 \(\d+ms\)$/);
    expect(lines[1]).toMatch(/^GET \/boom → 500 \(\d+ms\)$/);
    const off = requestLoggingPlugin({ enabled: false });
    const same = () => new Response("ok");
    expect(off(same)).toBe(same);
  });
});

describe("docs routes", () => {
  const app = (options: BrickOptions = {}) =>
    track(brick({ services: [], requestLogging: false, ...options }));

  it("serves Scalar, Swagger UI and the document at their default paths", async () => {
    const served = app({ title: "Test API" });
    const scalar = await get(served, "/docs");
    expect(scalar.status).toBe(200);
    expect(scalar.headers.get("content-type")).toContain("text/html");
    const html = await scalar.text();
    expect(html).toContain("@scalar/api-reference");
    expect(html).toContain('data-url="/openapi.json"');
    expect(html).toContain("Test API — API Reference");
    const swagger = await get(served, "/swagger");
    expect(swagger.status).toBe(200);
    const page = await swagger.text();
    expect(page).toContain("swagger-ui-dist");
    expect(page).toContain('url: "/openapi.json"');
    expect(page).toContain("Test API — Swagger UI");
    expect((await get(served, "/openapi.json")).status).toBe(200);
  });

  it("moves them with openApiPath, docsPath and swaggerPath", async () => {
    const served = app({
      openApiPath: "/spec.json",
      docsPath: "/api-docs",
      swaggerPath: "/ui",
    });
    expect((await get(served, "/spec.json")).status).toBe(200);
    expect(await (await get(served, "/api-docs")).text()).toContain(
      'data-url="/spec.json"',
    );
    expect(await (await get(served, "/ui")).text()).toContain(
      'url: "/spec.json"',
    );
    for (const path of ["/openapi.json", "/docs", "/swagger"])
      expect((await get(served, path)).status).toBe(404);
  });

  it("serves none of them with docs: false", async () => {
    const served = app({ docs: false });
    for (const path of ["/openapi.json", "/docs", "/swagger"])
      expect((await get(served, path)).status).toBe(404);
    // The document is still there for whoever builds it.
    expect(served.openApiDocument().openapi).toBe("3.1.0");
    expect(await served.referenceDocuments()).toEqual([]);
  });

  it("serves a reference page only for true or options with a path", async () => {
    const status = async (reference: BrickOptions["reference"]) =>
      (await get(app({ reference }), "/reference")).status;
    expect(await status(true)).toBe(200);
    expect(await status({ path: "/reference" })).toBe(200);
    // Options without a path (a title, or extra documents for the dashboard) add no page.
    expect(await status({ title: "Test API" })).toBe(404);
    expect(
      await status({
        documents: [{ title: "Auth", document: { openapi: "3.1.0" } }],
      }),
    ).toBe(404);
    expect(await status(undefined)).toBe(404);
  });

  it("titles the reference page, and points it at the document it is told", async () => {
    const page = await (
      await get(
        app({
          openApiPath: "/spec.json",
          reference: { path: "/ref", title: "Test API" },
        }),
        "/ref",
      )
    ).text();
    expect(page).toContain("Test API — API Reference");
    expect(page).toContain('data-url="/spec.json"');
    const custom = await (
      await get(
        app({ reference: { path: "/ref", specUrl: "/auth.json" } }),
        "/ref",
      )
    ).text();
    expect(custom).toContain('data-url="/auth.json"');
  });

  it("adds the documents of reference.documents to the dashboard's list, and skips one that fails", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const served = app({
        title: "Mine",
        reference: {
          documents: [
            { title: "Static", document: { openapi: "3.1.0" } },
            { title: "Lazy", document: async () => ({ openapi: "3.0.0" }) },
            {
              title: "Broken",
              document: () => {
                throw new Error("no docs");
              },
            },
          ],
        },
      });
      const documents = await served.referenceDocuments();
      expect(documents.map(({ title }) => title)).toEqual([
        "Mine",
        "Static",
        "Lazy",
      ]);
      expect(warn.mock.calls[0]?.[0]).toContain(
        '"Broken" API document: no docs',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the documentation folder in the definition, and refuses one without a folder", () => {
    expect(app().definition.documentation).toBeUndefined();
    expect(app({ documentation: "../docs" }).definition.documentation).toEqual({
      dir: "../docs",
    });
    expect(
      app({ documentation: { dir: "docs", components: "./mdx.tsx" } })
        .definition.documentation,
    ).toEqual({ dir: "docs", components: "./mdx.tsx" });
    expect(() => app({ documentation: "" })).toThrow(
      "documentation needs a folder",
    );
  });
});

describe("traceRoute", () => {
  it("records a server span for a raw route, and leaves its body readable", async () => {
    const handler = traceRoute("/raw/:id", async (request) =>
      Response.json({ body: await request.text() }, { status: 201 }),
    );
    const response = await handler(
      new Request("http://localhost/raw/7", {
        method: "POST",
        body: "payload",
      }),
    );
    expect(await response.json()).toEqual({ body: "payload" });
    const span = spanStore
      .spans()
      .findLast((item) => item.name === "POST /raw/:id");
    expect(span?.attributes["http.route"]).toBe("/raw/:id");
    expect(span?.attributes["http.response.status_code"]).toBe(201);
  });

  it("passes on the error of a handler that throws", async () => {
    const handler = traceRoute("/boom", () => {
      throw new Error("kaput");
    });
    await expect(handler(new Request("http://localhost/boom"))).rejects.toThrow(
      "kaput",
    );
  });
});
