import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import {
  brick,
  defineDatabase,
  defineSecret,
  defineService,
  exportArchitecture,
  isBrickApp,
  overrideSecret,
  requireBrickApp,
  resetSecrets,
} from "../src";
import { get, track } from "./helpers";

afterEach(() => resetSecrets());

function pagesApp() {
  const database = defineDatabase({ tables: {}, sqlite: ":memory:" });
  const pages = defineService("pages", { database });
  pages.action({
    name: "getPage",
    method: "GET",
    description: "Read one page",
    tags: ["read"],
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ id: Schema.String, title: Schema.String }),
    errors: { GONE: { message: "Page is gone", status: 410 } },
    authorize: () => Effect.succeed(true),
    execute: ({ input }) => Effect.succeed({ id: input.id, title: "Home" }),
  });
  pages.action({ name: "ping", execute: () => Effect.succeed("pong") });
  return track(brick({ services: [pages], requestLogging: false }));
}

describe("/_brick/services", () => {
  it("serves the architecture the CLI and the dashboard read", async () => {
    const app = pagesApp();
    const response = await get(app, "/_brick/services");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const architecture = await response.json();
    expect(architecture).toEqual(
      JSON.parse(JSON.stringify(exportArchitecture(app.definition))),
    );
    expect(architecture.version).toBe("1.0.0");
    const [pages] = architecture.services;
    expect(pages).toMatchObject({
      name: "pages",
      options: {},
      hasDatabase: true,
      databaseConfig: { engine: "sqlite", tables: [] },
    });
    expect(pages.actions).toHaveLength(2);
    const [getPage, ping] = pages.actions;
    expect(getPage).toMatchObject({
      name: "getPage",
      serviceName: "pages",
      method: "GET",
      path: "/api/pages/get-page",
      description: "Read one page",
      hasAuthorize: true,
      accessPolicy: "authorized",
      errors: { GONE: { message: "Page is gone", status: 410 } },
      tags: ["read"],
    });
    expect(getPage.inputSchema).toMatchObject({
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    });
    expect(getPage.outputSchema).toMatchObject({ type: "object" });
    expect(ping).toMatchObject({
      name: "ping",
      method: "POST",
      path: "/api/pages/ping",
      hasAuthorize: false,
      accessPolicy: "public",
    });
    expect(ping.inputSchema).toBeUndefined();
  });

  it("describes a service without a database", () => {
    const service = defineService("plain");
    service.action({ name: "go", execute: () => Effect.void });
    const app = track(brick({ services: [service], requestLogging: false }));
    const [schema] = exportArchitecture(app.definition).services;
    expect(schema).toMatchObject({ name: "plain", hasDatabase: false });
    expect(schema!.databaseConfig).toBeUndefined();
  });
});

describe("the app the CLI loads", () => {
  it("is recognised by isBrickApp and accepted by requireBrickApp", () => {
    const app = pagesApp();
    expect(isBrickApp(app)).toBe(true);
    expect(requireBrickApp(app)).toBe(app);
    for (const value of [undefined, null, {}, { fetch() {}, listen() {} }])
      expect(isBrickApp(value)).toBe(false);
    expect(() => requireBrickApp({})).toThrow(/default-export a BrickApp/);
  });

  it("serves on a port, refuses to be required once listening, and shuts down", async () => {
    const app = pagesApp();
    expect(app.server).toBeUndefined();
    expect(await app.serve({ port: 0 })).toBe(app);
    expect(app.server).toBeDefined();
    expect(() => requireBrickApp(app)).toThrow(/must not call \.listen\(\)/);
    const response = await fetch(new URL("/_health", app.server!.url));
    expect(response.status).toBe(200);
    await app.shutdown();
    expect(app.server).toBeUndefined();
  });

  it("hands over its OpenAPI documents", async () => {
    const app = pagesApp();
    expect(app.openApiDocument().paths["/api/pages/ping"]).toBeDefined();
    expect(await app.referenceDocuments()).toEqual([
      { title: "Brick API", document: app.openApiDocument() },
    ]);
    const quiet = track(
      brick({
        services: [defineService("quiet")],
        docs: false,
        requestLogging: false,
      }),
    );
    expect(await quiet.referenceDocuments()).toEqual([]);
  });
});

describe("secrets at startup", () => {
  it("fails fast when a required secret is missing, listing all of them", () => {
    defineSecret("BRICK_APP_MISSING_A");
    defineSecret("BRICK_APP_MISSING_B");
    expect(() => brick({ services: [] })).toThrow(
      "Missing required secrets: BRICK_APP_MISSING_A, BRICK_APP_MISSING_B",
    );
  });

  it("starts once they are set, or when validation is off", () => {
    defineSecret("BRICK_APP_MISSING_A");
    expect(() =>
      brick({ services: [], secrets: { validate: false } }),
    ).not.toThrow();
    overrideSecret("BRICK_APP_MISSING_A", "set");
    track(brick({ services: [], requestLogging: false }));
  });

  it("reads from the source the app is given", () => {
    defineSecret("BRICK_APP_MISSING_A");
    track(
      brick({
        services: [],
        requestLogging: false,
        secrets: { source: { get: () => "from-source" } },
      }),
    );
  });
});
