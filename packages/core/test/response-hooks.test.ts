import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  brick,
  defineService,
  definePlugin,
  resetGlobalRegistry,
  t,
  type BrickApp,
} from "../src";
import { Effect } from "effect";
import { postJson } from "./helpers";

const ORIGIN = "https://app.example.com";

beforeEach(resetGlobalRegistry);

type Options = Partial<Parameters<typeof brick>[0]>;

function app(options: Options = {}) {
  const service = defineService("s");
  service.action({ name: "ok", execute: () => ({ ok: true }) });
  service.action({
    name: "boom",
    execute: () => {
      throw new Error("secret sql");
    },
  });
  service.action({
    name: "val",
    input: t.Object({ a: t.String() }),
    execute: () => ({}),
  });
  const plugin = definePlugin({
    name: "@acme/mw",
    app: ({ middleware }) => {
      middleware(({ request, set }: any) => {
        set.headers["x-passed"] = "yes";
        const path = new URL(request.url).pathname;
        if (path === "/answered") return new Response("hi");
        if (path === "/broken") throw new Error("mw secret");
        return undefined;
      });
    },
  });
  return brick({
    services: [service],
    requestLogging: false,
    cors: { origin: [ORIGIN] },
    plugins: [plugin()],
    endpoints: [
      { method: "GET", path: "/raw", handler: () => "raw" },
      {
        method: "GET",
        path: "/raw-boom",
        handler: () => {
          throw new Error("endpoint secret");
        },
      },
    ],
    ...options,
  });
}

const quiet = () => spyOn(console, "error").mockImplementation(() => {});
const send = (server: BrickApp, path: string, init?: RequestInit) =>
  server.handle(new Request(`http://localhost${path}`, init));
const get = (server: BrickApp, path: string) => send(server, path);

describe("brick({ onResponse })", () => {
  it("sets headers on every kind of response, and keeps the trace headers", async () => {
    const log = quiet();
    try {
      const server = app({
        onResponse: ({ headers }) =>
          void headers.set("x-frame-options", "DENY"),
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
        Object.fromEntries(
          Object.keys(responses).map((name) => [name, "DENY"]),
        ),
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
    } finally {
      log.mockRestore();
    }
  });

  it("sees the CORS headers, and can append to, replace and remove headers", async () => {
    const seen: [number, string | null][] = [];
    const server = app({
      onResponse: async ({ status, headers }) => {
        await Promise.resolve();
        seen.push([status, headers.get("access-control-allow-origin")]);
        headers.append("vary", "Cookie");
        headers.set("x-request-id", "mine");
        headers.delete("x-trace-id");
      },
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

  it("takes an Effect, as other callbacks do", async () => {
    const server = app({
      onResponse: ({ headers }) =>
        Effect.sync(() => void headers.set("x-effect", "1")),
    });
    expect((await postJson(server, "/api/s/ok")).headers.get("x-effect")).toBe(
      "1",
    );
  });

  it("sends the response as it was when the hook fails", async () => {
    const log = quiet();
    try {
      for (const onResponse of [
        ({ headers }: { headers: Headers }) => {
          headers.set("x-half", "1");
          throw new Error("thrown");
        },
        async ({ headers }: { headers: Headers }) => {
          headers.set("x-half", "1");
          throw new Error("rejected");
        },
      ]) {
        const response = await postJson(app({ onResponse }), "/api/s/ok");
        expect(response.status).toBe(200);
        expect(response.headers.has("x-half")).toBe(false);
        expect(await response.json()).toEqual({ ok: true });
      }
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

describe("brick({ onError })", () => {
  it("gets the error and the request of each 5xx, and nothing else", async () => {
    const log = quiet();
    try {
      const calls: { error: unknown; path: string; status: number }[] = [];
      const server = app({
        onError: ({ error, request, response }) => {
          calls.push({
            error,
            path: new URL(request.url).pathname,
            status: response.status,
          });
        },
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
      expect((calls[1]!.error as Error).message).toBe("endpoint secret");
      expect((calls[2]!.error as Error).message).toBe("mw secret");
      // The caller still never sees it.
      expect(JSON.stringify(await failed.json())).not.toContain("secret");
    } finally {
      log.mockRestore();
    }
  });

  it("can replace the response, which keeps the trace headers and takes the app's headers", async () => {
    const log = quiet();
    try {
      const server = app({
        onError: async () =>
          Response.json(
            { message: "Internal Server Error" },
            { status: 500, headers: { "cache-control": "no-store" } },
          ),
        onResponse: ({ headers }) =>
          void headers.set("x-frame-options", "DENY"),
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
    } finally {
      log.mockRestore();
    }
  });

  it("sends the response as it was when the hook fails", async () => {
    const log = quiet();
    try {
      for (const onError of [
        () => {
          throw new Error("thrown");
        },
        async () => {
          throw new Error("rejected");
        },
      ]) {
        const response = await postJson(app({ onError }), "/api/s/boom");
        expect(response.status).toBe(500);
        expect((await response.json()).code).toBe("INTERNAL_SERVER_ERROR");
      }
    } finally {
      log.mockRestore();
    }
  });
});
