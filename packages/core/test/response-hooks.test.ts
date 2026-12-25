import { describe, expect, it, spyOn } from "bun:test";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { get, postJson, track } from "./helpers";

const ORIGIN = "https://app.example.com";

type Options = Partial<Parameters<typeof Brick.App>[0]>;

function app(options: Options = {}) {
  const service = Brick.Service("s");
  service.action({ name: "ok", execute: () => Effect.succeed({ ok: true }) });
  service.action({
    name: "boom",
    execute: () => Effect.die(new Error("secret sql")),
  });
  service.action({
    name: "val",
    input: Schema.Struct({ a: Schema.String }),
    execute: () => Effect.succeed({}),
  });
  const plugin = Brick.Plugin({
    name: "@acme/mw",
    app: ({ middleware }) => {
      middleware(({ request, set }) =>
        Effect.sync(() => {
          set.headers["x-passed"] = "yes";
          const path = new URL(request.url).pathname;
          if (path === "/answered") return new Response("hi");
          if (path === "/broken") throw new Error("mw secret");
          return undefined;
        }),
      );
    },
  });
  return track(
    Brick.App({
      services: [service],
      requestLogging: false,
      cors: { origin: [ORIGIN] },
      plugins: [plugin()],
      endpoints: [
        {
          method: "GET",
          path: "/raw",
          handler: () => Effect.succeed("raw"),
        },
        {
          method: "GET",
          path: "/own",
          handler: () =>
            Effect.succeed(
              new Response("own", { headers: { "x-passed": "own" } }),
            ),
        },
        {
          method: "GET",
          path: "/raw-boom",
          handler: () => Effect.die(new Error("endpoint secret")),
        },
      ],
      ...options,
    }),
  );
}

const quiet = () => spyOn(console, "error").mockImplementation(() => {});
const send = (server: Brick.App, path: string, init?: RequestInit) =>
  server.handle(new Request(`http://localhost${path}`, init));

describe("Brick.App({ onResponse })", () => {
  it("sets headers on every kind of response, and keeps the trace headers", async () => {
    quiet();
    const server = app({
      onResponse: ({ headers }) =>
        Effect.sync(() => headers.set("x-frame-options", "DENY")),
    });
    const responses = {
      action: await postJson(server, "/api/s/ok"),
      invalid: await postJson(server, "/api/s/val", {}),
      failed: await postJson(server, "/api/s/boom"),
      endpoint: await get(server, "/raw"),
      endpointFailed: await get(server, "/raw-boom"),
      health: await get(server, "/_health"),
      openapi: await get(server, "/openapi.json"),
      docs: await get(server, "/docs"),
      notFound: await get(server, "/nope"),
      middleware: await get(server, "/answered"),
      middlewareFailed: await get(server, "/broken"),
      preflight: await send(server, "/api/s/ok", {
        method: "OPTIONS",
        headers: {
          origin: ORIGIN,
          "access-control-request-method": "POST",
        },
      }),
    };
    expect(
      Object.fromEntries(
        Object.entries(responses).map(([name, response]) => [
          name,
          response.headers.get("x-frame-options"),
        ]),
      ),
    ).toEqual(
      Object.fromEntries(Object.keys(responses).map((name) => [name, "DENY"])),
    );
    expect(responses.invalid.status).toBe(400);
    expect(responses.failed.status).toBe(500);
    expect(responses.notFound.status).toBe(404);
    expect(responses.preflight.status).toBe(204);
    for (const name of ["action", "invalid", "failed", "endpoint"] as const) {
      expect(responses[name].headers.get("x-trace-id")).toBeTruthy();
      expect(responses[name].headers.get("x-request-id")).toBeTruthy();
    }
    expect(await responses.action.json()).toEqual({ ok: true });
  });

  it("sees the CORS headers, and can append to, replace and remove headers", async () => {
    const seen: [number, string | null][] = [];
    const server = app({
      onResponse: ({ status, headers }) =>
        Effect.sync(() => {
          seen.push([status, headers.get("access-control-allow-origin")]);
          headers.append("vary", "Cookie");
          headers.set("x-request-id", "mine");
          headers.delete("x-trace-id");
        }),
    });
    const response = await postJson(
      server,
      "/api/s/ok",
      {},
      { origin: ORIGIN },
    );
    expect(seen).toEqual([[200, ORIGIN]]);
    expect(response.headers.get("vary")).toBe("Origin, Cookie");
    expect(response.headers.get("x-request-id")).toBe("mine");
    expect(response.headers.has("x-trace-id")).toBe(false);
  });

  it("keeps the headers a passing middleware set, under the response's own", async () => {
    const server = app();
    expect((await get(server, "/raw")).headers.get("x-passed")).toBe("yes");
    expect((await get(server, "/nope")).headers.get("x-passed")).toBe("yes");
    expect((await get(server, "/answered")).headers.get("x-passed")).toBe(
      "yes",
    );
    expect((await get(server, "/own")).headers.get("x-passed")).toBe("own");
  });

  it("sends the response as it was when the hook fails", async () => {
    const log = quiet();
    for (const onResponse of [
      ({ headers }: { headers: Headers }) =>
        Effect.sync(() => headers.set("x-half", "1")).pipe(
          Effect.andThen(Effect.fail("nope")),
        ),
      ({ headers }: { headers: Headers }) =>
        Effect.sync(() => {
          headers.set("x-half", "1");
          throw new Error("thrown");
        }),
    ]) {
      const server = app({ onResponse });
      const response = await postJson(server, "/api/s/ok");
      expect(response.status).toBe(200);
      expect(response.headers.has("x-half")).toBe(false);
      expect(await response.json()).toEqual({ ok: true });
    }
    expect(log).toHaveBeenCalled();
  });
});

describe("Brick.App({ onError })", () => {
  it("gets the error and the request of each 5xx, and nothing else", async () => {
    quiet();
    const calls: { error: unknown; path: string; status: number }[] = [];
    const server = app({
      onError: ({ error, request, response }) =>
        Effect.sync(() => {
          calls.push({
            error,
            path: new URL(request.url).pathname,
            status: response.status,
          });
        }),
    });
    await postJson(server, "/api/s/ok");
    await postJson(server, "/api/s/val", {});
    await get(server, "/nope");
    const failed = await postJson(server, "/api/s/boom");
    await get(server, "/raw-boom");
    await get(server, "/broken");
    expect(calls.map(({ path, status }) => [path, status])).toEqual([
      ["/api/s/boom", 500],
      ["/raw-boom", 500],
      ["/broken", 500],
    ]);
    expect((calls[0]!.error as Error).message).toBe("secret sql");
    expect((calls[2]!.error as Error).message).toBe("mw secret");
    // The caller still never sees it.
    expect(JSON.stringify(await failed.json())).not.toContain("secret");
  });

  it("can replace the response, which keeps the trace headers and takes the app's headers", async () => {
    quiet();
    const server = app({
      onError: () =>
        Effect.succeed(
          Response.json(
            { message: "Internal Server Error" },
            { status: 500, headers: { "cache-control": "no-store" } },
          ),
        ),
      onResponse: ({ headers }) =>
        Effect.sync(() => headers.set("x-frame-options", "DENY")),
    });
    const response = await postJson(server, "/api/s/boom");
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      message: "Internal Server Error",
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("x-trace-id")).toBeTruthy();
    expect(response.headers.get("x-request-id")).toBeTruthy();
  });

  it("sends the response as it was when the hook fails", async () => {
    quiet();
    for (const onError of [
      () => Effect.fail("nope"),
      () => Effect.die(new Error("thrown")),
    ]) {
      const server = app({ onError });
      const response = await postJson(server, "/api/s/boom");
      expect(response.status).toBe(500);
      expect((await response.json()).code).toBe("INTERNAL_SERVER_ERROR");
    }
  });

  it("gives a response from the hook the CORS headers, and those a middleware set", async () => {
    quiet();
    const server = app({
      onError: () => Effect.succeed(new Response("sorry", { status: 503 })),
    });
    const response = await send(server, "/raw-boom", {
      headers: { origin: ORIGIN },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(response.headers.get("vary")).toContain("Origin");
    expect(response.headers.get("x-passed")).toBe("yes");
    expect(response.headers.get("x-trace-id")).toBeTruthy();
  });
});

describe("a reply that no Response can be made of", () => {
  it.each([
    ["a middleware returns it", () => Effect.succeed(Response.error())],
    [
      "a middleware fails with status 0",
      () =>
        Effect.fail(
          new Brick.BrickError({ code: "NONE", message: "none", status: 0 }),
        ),
    ],
  ])("is the logged 500 when %s", async (_, reply) => {
    const logged = quiet();
    logged.mockClear();
    const failures: unknown[] = [];
    const plugin = Brick.Plugin({
      name: "@acme/none",
      app: ({ middleware }) => {
        middleware(({ set }) => {
          set.headers["x-passed"] = "yes";
          return reply();
        });
      },
    });
    const server = app({
      plugins: [plugin()],
      onError: ({ error }) => Effect.sync(() => void failures.push(error)),
      onResponse: ({ headers }) =>
        Effect.sync(() => headers.set("x-frame-options", "DENY")),
    });
    const { port } = server.listen(0);
    for (const response of [
      await get(server, "/raw"),
      await fetch(`http://localhost:${port}/raw`),
    ]) {
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        code: "INTERNAL_SERVER_ERROR",
        status: 500,
      });
      expect(response.headers.get("x-passed")).toBe("yes");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    }
    const message = "Brick: no response can have the status 0";
    expect(failures).toEqual([new Error(message), new Error(message)]);
    expect(
      logged.mock.calls.filter((call) => call.join(" ").includes(message)),
    ).toHaveLength(2);
  });

  it("is a failure of onError, which keeps Brick's own 500", async () => {
    const logged = quiet();
    logged.mockClear();
    const server = app({ onError: () => Effect.succeed(Response.error()) });
    const { port } = server.listen(0);
    for (const response of [
      await postJson(server, "/api/s/boom"),
      await fetch(`http://localhost:${port}/api/s/boom`, { method: "POST" }),
    ]) {
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        code: "INTERNAL_SERVER_ERROR",
      });
    }
    expect(
      logged.mock.calls.filter((call) =>
        call.join(" ").includes("The onError hook failed"),
      ),
    ).toHaveLength(2);
  });
});
