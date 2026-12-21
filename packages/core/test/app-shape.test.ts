import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { defineSecret, overrideSecret, resetSecrets } from "../src";
import { get, track } from "./helpers";

afterEach(() => resetSecrets());

class Gone extends Schema.TaggedError<Gone>()(
  "Gone",
  { message: Schema.String },
  { httpApiStatus: 410 },
) {}

function pagesApp() {
  const database = Brick.Database("pages", { tables: {}, sqlite: ":memory:" });
  const pages = Brick.Service("pages", { database });
  pages.action({
    name: "getPage",
    method: "GET",
    description: "Read one page",
    tags: ["read"],
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ id: Schema.String, title: Schema.String }),
    errors: [Gone],
    guard: () => Effect.void,
    execute: ({ input }) => Effect.succeed({ id: input.id, title: "Home" }),
  });
  pages.action({ name: "ping", execute: () => Effect.succeed("pong") });
  return track(Brick.App({ services: [pages], requestLogging: false }));
}

describe("/_brick/services", () => {
  it("serves the architecture the CLI and the dashboard read", async () => {
    const app = pagesApp();
    const response = await get(app, "/_brick/services");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const architecture = await response.json();
    expect(architecture).toEqual(
      JSON.parse(JSON.stringify(Brick.exportArchitecture(app.definition))),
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
      errors: [{ tag: "Gone", code: "GONE", status: 410 }],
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
    const service = Brick.Service("plain");
    service.action({ name: "go", execute: () => Effect.void });
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    const [schema] = Brick.exportArchitecture(app.definition).services;
    expect(schema).toMatchObject({ name: "plain", hasDatabase: false });
    expect(schema!.databaseConfig).toBeUndefined();
  });
});

describe("sockets and the client contract", () => {
  class TooLong extends Schema.TaggedError<TooLong>()(
    "TooLong",
    { message: Schema.String },
    { httpApiStatus: 422 },
  ) {}

  function chatApp() {
    const chat = Brick.Service("chat");
    chat.socket({
      name: "live",
      path: "/live",
      description: "Live messages",
      input: { say: Schema.String },
      output: {
        message: Schema.Struct({ text: Schema.String, at: Schema.Date }),
      },
      errors: [TooLong],
      handlers: {
        say: ({ input, socket }) =>
          socket.send("message", { text: input, at: new Date(0) }),
      },
    });
    chat.action({
      name: "history",
      method: "GET",
      input: Schema.Struct({ room: Schema.String }),
      output: Schema.Array(Schema.String),
      errors: [Gone],
      execute: () => Effect.succeed([]),
    });
    chat.action({ name: "ping", execute: () => Effect.succeed("pong") });
    return track(
      Brick.App({ services: [chat], requestLogging: false, docs: false }),
    );
  }

  it("lists sockets in the definition and in /_brick/services, as core does", async () => {
    const app = chatApp();
    const socket = {
      name: "live",
      path: "/api/chat/live",
      description: "Live messages",
      input: ["say"],
      output: ["message"],
      hasAuthorize: false,
      service: "chat",
    };
    expect(app.definition.sockets).toEqual([socket]);
    const architecture = await (await get(app, "/_brick/services")).json();
    expect(architecture.services[0].sockets).toEqual([socket]);
    expect(app.architecture()).toEqual(architecture);
  });

  it("describes each route and socket with the JSON Schemas of what travels", () => {
    const contract = chatApp().clientContract();
    expect(contract.actions.map((a) => [a.name, a.method, a.path])).toEqual([
      ["history", "GET", "/api/chat/history"],
      ["ping", "POST", "/api/chat/ping"],
    ]);
    expect(contract.actions[0]).toMatchObject({
      input: { type: "object", properties: { room: { type: "string" } } },
      errors: [{ code: "GONE", status: 410 }],
    });
    expect(contract.actions[1]!.input).toBeUndefined();
    const [socket] = contract.sockets;
    expect(socket).toMatchObject({
      service: "chat",
      name: "live",
      path: "/api/chat/live",
      input: { say: { type: "string" } },
      errors: [{ code: "TOO_LONG", status: 422 }],
    });
    // The JSON side: a Date travels as a string, and the object is not open.
    expect(socket!.output.message).toMatchObject({
      properties: { text: { type: "string" }, at: { type: "string" } },
    });
    expect(socket!.output.message).not.toHaveProperty("additionalProperties");
  });
});

describe("the app the CLI loads", () => {
  it("is recognised by isBrickApp and accepted by requireBrickApp", () => {
    const app = pagesApp();
    expect(Brick.isBrickApp(app)).toBe(true);
    expect(Brick.requireBrickApp(app)).toBe(app);
    for (const value of [undefined, null, {}, { fetch() {}, listen() {} }])
      expect(Brick.isBrickApp(value)).toBe(false);
    expect(() => Brick.requireBrickApp({})).toThrow(/made with Brick\.App\(\)/);
  });

  it("serves on a port, refuses to be required once listening, and shuts down", async () => {
    const app = pagesApp();
    expect(app.server).toBeUndefined();
    expect(await app.serve({ port: 0 })).toBe(app);
    expect(app.server).toBeDefined();
    expect(() => Brick.requireBrickApp(app)).toThrow(
      /must not call \.listen\(\)/,
    );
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
      Brick.App({
        services: [Brick.Service("quiet")],
        docs: false,
        requestLogging: false,
      }),
    );
    expect(await quiet.referenceDocuments()).toEqual([]);
  });
});

describe("secrets at startup", () => {
  it("builds and answers without them, so a test can import the app", async () => {
    defineSecret("BRICK_APP_MISSING_A");
    const app = pagesApp();
    expect((await get(app, "/api/pages/get-page?id=p1")).status).toBe(200);
  });

  it("fails start() and listen() when a required secret is missing, listing all of them", async () => {
    defineSecret("BRICK_APP_MISSING_A");
    defineSecret("BRICK_APP_MISSING_B");
    const app = track(Brick.App({ services: [], requestLogging: false }));
    const message =
      "Missing required secrets: BRICK_APP_MISSING_A, BRICK_APP_MISSING_B";
    await expect(app.start()).rejects.toThrow(message);
    // Before it binds the port, so nothing is served.
    expect(() => app.listen(0)).toThrow(message);
    expect(app.server).toBeUndefined();
  });

  it("starts once they are set, or when validation is off", async () => {
    defineSecret("BRICK_APP_MISSING_A");
    await track(
      Brick.App({ services: [], secrets: { validate: false } }),
    ).start();
    overrideSecret("BRICK_APP_MISSING_A", "set");
    await track(Brick.App({ services: [], requestLogging: false })).start();
  });

  it("reads from the source the app is given", async () => {
    defineSecret("BRICK_APP_MISSING_A");
    await track(
      Brick.App({
        services: [],
        requestLogging: false,
        secrets: { source: { get: () => "from-source" } },
      }),
    ).start();
  });
});
