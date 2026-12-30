import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import {
  ActionExecutionError,
  BrickServerError,
  BrickTransportError,
  createBrickClient,
  isBrickServerError,
  isBrickTransportError,
  ValidationError,
  type BrickClientAction,
  type BrickClientOptions,
} from "../src/client";
import { track } from "./helpers";

type Page = { id: string; title: string };
/** A contract as `brick gen client` types it. */
type AppContract = {
  page: {
    list: BrickClientAction<
      { limit?: number; sort?: string },
      { items: Page[]; total: number }
    >;
    create: BrickClientAction<
      { title: string; content: string },
      Page,
      { SLUG_EXISTS: { message: string; status: 409 } }
    >;
  };
  billing: { charge: BrickClientAction<{ amount: number }, { ok: boolean }> };
};

const route = (
  serviceName: string,
  name: string,
  method: string,
  path: string,
) => ({
  kind: "action" as const,
  name,
  serviceName,
  config: { method, path },
});

interface Captured {
  url: string;
  init: RequestInit;
}

function mockFetch(
  handler: (captured: Captured) => Response | Promise<Response>,
) {
  const calls: Captured[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const captured = { url: String(url), init };
    calls.push(captured);
    return handler(captured);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const client = (
  fetchImpl: BrickClientOptions["fetch"],
  contract?: Record<string, unknown>,
) =>
  createBrickClient<AppContract>({
    baseUrl: "http://localhost:4000",
    fetch: fetchImpl,
    ...(contract && { contract }),
  });

describe("createBrickClient", () => {
  it("calls fetch detached, as a browser requires", async () => {
    const api = client(function (this: unknown) {
      if (this !== undefined && this !== globalThis)
        throw new TypeError("Illegal invocation");
      return Promise.resolve(new Response("ok"));
    } as unknown as typeof fetch);
    // The fake server answers with a string, whatever the contract says.
    expect((await api.billing.charge({ amount: 1 })) as unknown).toBe("ok");
  });

  it("reads a text/plain body as is, and an untyped one as JSON when it parses", async () => {
    const read = (text: string, contentType?: string) =>
      client(async () => {
        const response = new Response(text);
        if (contentType) response.headers.set("content-type", contentType);
        else response.headers.delete("content-type");
        return response;
      }).billing.charge({ amount: 1 }) as Promise<unknown>;
    for (const text of ["Echo: local", "true", "", '"quoted"'])
      expect(await read(text, "text/plain; charset=utf-8")).toBe(text);
    expect(await read("Echo: local")).toBe("Echo: local");
    expect(await read("true")).toBe(true);
    expect(await read('"quoted"')).toBe("quoted");
  });

  it("rejects a malformed JSON body as a transport error", async () => {
    const api = client(
      mockFetch(
        () =>
          new Response("invalid JSON", {
            headers: { "content-type": "application/json" },
          }),
      ).fetchImpl,
    );
    const failure = await api.page.list({}).catch((error) => error);
    expect(failure).toBeInstanceOf(BrickTransportError);
    expect(isBrickTransportError(failure)).toBe(true);
    expect(failure.status).toBe(200);
  });

  it("sends a GET route's input as a query string, arrays as repeated keys", async () => {
    const { fetchImpl, calls } = mockFetch(() =>
      json({ items: [{ id: "pg_1", title: "Hello" }], total: 1 }),
    );
    const api = client(fetchImpl, {
      page: { list: route("content", "list", "GET", "/api/page") },
    });
    const pages = await api.page.list({ limit: 10, sort: "-createdAt" });
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.url).toBe(
      "http://localhost:4000/api/page?limit=10&sort=-createdAt",
    );
    expect(calls[0]!.init.body).toBeUndefined();
    expect(pages.items[0]!.title).toBe("Hello");

    await (api.page.list as any)({
      fields: ["name", "title"],
      skip: undefined,
    });
    expect(calls[1]!.url).toBe(
      "http://localhost:4000/api/page?fields=name&fields=title",
    );
  });

  it("sends a POST route's input as a JSON body", async () => {
    const { fetchImpl, calls } = mockFetch(() =>
      json({ id: "pg_2", title: "Hello" }),
    );
    const api = client(fetchImpl, {
      page: { create: route("content", "create", "POST", "/api/page") },
    });
    const created = await api.page.create({ title: "Hello", content: "World" });
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.url).toBe("http://localhost:4000/api/page");
    expect(calls[0]!.init.headers).toMatchObject({
      "content-type": "application/json",
    });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      title: "Hello",
      content: "World",
    });
    expect(created.id).toBe("pg_2");
  });

  it("fills path parameters, encoded, without sending them again or changing the input", async () => {
    const { fetchImpl, calls } = mockFetch(() => json("ok"));
    const api = createBrickClient<any>({
      baseUrl: "http://localhost:4000",
      prefix: "/v2",
      fetch: fetchImpl,
      contract: {
        records: {
          value: route(
            "records",
            "value",
            "POST",
            "/v2/records/:doctype/value/:doctype",
          ),
          item: route("records", "item", "DELETE", "/v2/records/:id"),
        },
      },
    });
    const input = { doctype: "CRM/Deal #1", fields: ["name"] };
    await api.records.value(input);
    expect(calls[0]!.url).toBe(
      "http://localhost:4000/v2/records/CRM%2FDeal%20%231/value/CRM%2FDeal%20%231",
    );
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      fields: ["name"],
    });
    expect(input.doctype).toBe("CRM/Deal #1");

    await api.records.item({ id: "a/b" });
    expect(`${calls[1]!.init.method} ${calls[1]!.url}`).toBe(
      "DELETE http://localhost:4000/v2/records/a%2Fb",
    );

    await expect(api.records.value({ fields: [] })).rejects.toThrow(
      "Missing path parameter 'doctype'",
    );
    expect(calls).toHaveLength(2);
  });

  describe("a path parameter stays in its segment", () => {
    const service = Brick.Service("items");
    for (const [name, method, path] of [
      ["one", "GET", "/:id"],
      ["archiveOne", "POST", "/:id/archive"],
      ["dotted", "POST", "/.:id/dotted"],
    ] as const)
      service.action({
        name,
        method,
        path,
        input: Schema.Struct({ id: Schema.String }),
        execute: ({ input }) => Effect.succeed({ [name]: input.id }),
      });
    const setup = () => {
      const app = track(
        Brick.App({ services: [service], docs: false, requestLogging: false }),
      );
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: app.fetch,
      });
      let sent = 0;
      const api = createBrickClient<any>({
        baseUrl: `http://127.0.0.1:${server.port}`,
        contract: {
          items: Object.fromEntries(
            app
              .clientContract()
              .actions.map(({ service, name, method, path }) => [
                name,
                route(service, name, method, path),
              ]),
          ),
        },
        fetch: (input, init) => {
          sent++;
          return fetch(input, init);
        },
      });
      return {
        items: api.items,
        sent: () => sent,
        [Symbol.asyncDispose]: () => server.stop(true),
      };
    };

    it("and reaches the server as it was", async () => {
      await using client = setup();
      for (const id of [
        "%2e%2e",
        ".%2E",
        "...",
        "../..",
        "..\\",
        "/",
        "\\",
        "a/b?c#d;e",
        "\0",
        " ",
        "é😀",
        ":id",
        "a".repeat(100),
      ]) {
        expect(await client.items.one({ id })).toEqual({ one: id });
        expect(await client.items.archiveOne({ id })).toEqual({
          archiveOne: id,
        });
      }
      // With the text before it, this one is no `..` segment.
      expect(await client.items.dotted({ id: ".." })).toEqual({ dotted: ".." });
    });

    it("or rejects before the request, when no URL can hold it", async () => {
      await using client = setup();
      for (const id of [".", "..", [".."], "\ud800", "a\udc00"])
        for (const name of ["one", "archiveOne"])
          await expect(client.items[name]({ id })).rejects.toThrow(
            "Path parameter 'id' cannot be",
          );
      await expect(client.items.dotted({ id: "." })).rejects.toThrow(
        "Path parameter 'id' cannot be",
      );
      for (const id of ["", [], null, undefined])
        await expect(client.items.archiveOne({ id })).rejects.toThrow(
          "Missing path parameter 'id'",
        );
      expect(client.sent()).toBe(0);
    });

    it("as the names of a call without a contract do", async () => {
      const { fetchImpl, calls } = mockFetch(() => json("ok"));
      const api = createBrickClient<any>({
        baseUrl: "http://localhost:4000",
        fetch: fetchImpl,
      });
      for (const call of [
        api[".."].list,
        api[""].list,
        api.page[".."],
        api.page[""],
        api.page[""][""],
      ])
        await expect(call()).rejects.toThrow("A name cannot be");
      expect(calls).toHaveLength(0);
      await api.page.rowActions.markDone();
      expect(calls[0]!.url).toBe(
        "http://localhost:4000/api/page/row-actions.mark-done",
      );
    });
  });

  it("sends one value for a header, the call's wins, in any letter case", async () => {
    const { fetchImpl, calls } = mockFetch(() => json("ok"));
    const api = createBrickClient<any>({
      baseUrl: "http://localhost:4000",
      headers: {
        authorization: "Bearer app",
        Accept: "application/vnd.app+json",
        "Content-Type": "text/plain",
        "X-Team": "a",
      },
      fetch: fetchImpl,
    });
    const headers = { Authorization: "Bearer call", "x-team": "b" };
    await api.page.create({ title: "x" }, { headers });
    await api.page.create({ file: new Blob(["x"]) }, { headers });
    const [sent, form] = calls.map(({ init }) =>
      Object.fromEntries(new Headers(init.headers)),
    );
    const merged = {
      accept: "application/vnd.app+json",
      authorization: "Bearer call",
      "x-team": "b",
    };
    expect(sent).toEqual({ ...merged, "content-type": "application/json" });
    // `fetch` sets the type of a form, with its boundary.
    expect(form).toEqual(merged);
    // A `fetch` of the app's own reads the names as they were given.
    expect(calls[0]!.init.headers).toHaveProperty("Authorization");
  });

  it("posts to /<prefix>/<service>/<action> in kebab case without a contract", async () => {
    const { fetchImpl, calls } = mockFetch(() => json({ ok: true }));
    const api = createBrickClient<any>({
      baseUrl: "http://localhost:4000",
      fetch: fetchImpl,
    });
    expect(await api.billingOps.chargeCard({ amount: 500 })).toEqual({
      ok: true,
    });
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.url).toBe(
      "http://localhost:4000/api/billing-ops/charge-card",
    );
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ amount: 500 });
  });

  it("normalizes baseUrl and prefix, merges headers, and sets a timeout signal", async () => {
    const { fetchImpl, calls } = mockFetch(() => json({ ok: true }));
    let token = "tok_1";
    const api = createBrickClient<AppContract>({
      baseUrl: "http://localhost:4000///",
      prefix: "v1/",
      headers: () => ({ authorization: `Bearer ${token}`, "x-team": "a" }),
      timeoutMs: 1000,
      fetch: fetchImpl,
    });
    await api.billing.charge({ amount: 1 }, { headers: { "x-team": "b" } });
    token = "tok_2";
    await api.billing.charge({ amount: 1 });
    expect(calls[0]!.url).toBe("http://localhost:4000/v1/billing/charge");
    expect(calls[0]!.init.headers).toMatchObject({
      accept: "application/json",
      authorization: "Bearer tok_1",
      "x-team": "b",
    });
    // A header thunk runs per call, so a rotated token is sent.
    expect(calls[1]!.init.headers).toMatchObject({
      authorization: "Bearer tok_2",
      "x-team": "a",
    });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(() => createBrickClient({ baseUrl: "/", fetch: fetchImpl })).toThrow(
      "`baseUrl` must not be empty",
    );
  });

  it("rejects a declared failure and a validation failure with the exported classes, their code and status", async () => {
    const declared = client(
      mockFetch(() =>
        json(
          {
            name: "ActionExecutionError",
            code: "SLUG_EXISTS",
            message: "Slug taken",
            status: 409,
            details: { slug: "hello" },
          },
          409,
        ),
      ).fetchImpl,
    );
    const failure = await declared.page
      .create({ title: "Hello", content: "World" })
      .catch((error) => error);
    expect(failure).toBeInstanceOf(ActionExecutionError);
    expect(failure).toMatchObject({
      name: "ActionExecutionError",
      code: "SLUG_EXISTS",
      message: "Slug taken",
      status: 409,
      details: { slug: "hello" },
    });

    const invalid = client(
      mockFetch(() =>
        json(
          {
            name: "ValidationError",
            message: "Validation failed",
            status: 400,
            errors: [{ path: "/title", message: "Required" }],
          },
          400,
        ),
      ).fetchImpl,
    );
    const rejected = await invalid.page
      .create({ title: "Hello", content: "World" })
      .catch((error) => error);
    expect(rejected).toBeInstanceOf(ValidationError);
    expect(rejected).toMatchObject({
      name: "ValidationError",
      code: "VALIDATION_FAILED",
      status: 400,
      errors: [{ path: "/title", message: "Required" }],
    });
  });

  it("tells an unexpected server error from a transport failure and a cancellation", async () => {
    const server = await client(
      mockFetch(() =>
        json(
          { name: "InternalServerError", message: "boom", status: 500 },
          500,
        ),
      ).fetchImpl,
    )
      .page.list({ limit: 1 })
      .catch((error) => error);
    expect(server).toBeInstanceOf(BrickServerError);
    expect(isBrickServerError(server)).toBe(true);
    expect(isBrickTransportError(server)).toBe(false);
    expect(server).toMatchObject({ status: 500, body: { message: "boom" } });

    // A 4xx outside the contract, with no code, is the transport's.
    const unknown4xx = await client(
      mockFetch(() => json({ oops: true }, 418)).fetchImpl,
    )
      .page.list({ limit: 1 })
      .catch((error) => error);
    expect(unknown4xx).toBeInstanceOf(BrickTransportError);
    expect(unknown4xx.status).toBe(418);

    const network = await client(
      mockFetch(() => {
        throw new TypeError("fetch failed");
      }).fetchImpl,
    )
      .page.list({ limit: 1 })
      .catch((error) => error);
    expect(network).toBeInstanceOf(BrickTransportError);
    expect(isBrickServerError(network)).toBe(false);
    expect(network.url).toBe("http://localhost:4000/api/page/list");
    expect(network.cause).toBeInstanceOf(TypeError);

    // A cancellation is never wrapped, so `error.name === "AbortError"` holds.
    const aborted = await client((async (_url: string, init: RequestInit) => {
      init.signal?.throwIfAborted();
      return json({});
    }) as typeof fetch)
      .page.list({ limit: 1 }, { signal: AbortSignal.abort() })
      .catch((error) => error);
    expect(aborted).toBeInstanceOf(DOMException);
    expect(aborted.name).toBe("AbortError");
  });

  it("calls an action's custom path where the server mounts it, from the app's own contract", async () => {
    const service = Brick.Service("customRecords");
    service.action({
      name: "lookup",
      method: "GET",
      path: "/:id/value",
      input: Schema.Struct({ id: Schema.String, field: Schema.String }),
      execute: ({ input }) =>
        Effect.succeed({ value: `${input.id}:${input.field}` }),
    });
    const app = track(
      Brick.App({
        services: [service],
        prefix: "/v2",
        docs: false,
        requestLogging: false,
      }),
    );
    const [lookup] = app.clientContract().actions;
    const api = createBrickClient<any>({
      baseUrl: "http://localhost",
      prefix: "/v2",
      contract: {
        customRecords: {
          lookup: route(
            lookup!.service,
            lookup!.name,
            lookup!.method,
            lookup!.path,
          ),
        },
      },
      fetch: (input, init) => app.handle(new Request(input, init)),
    });
    expect(await api.customRecords.lookup({ id: "a b", field: "x" })).toEqual({
      value: "a b:x",
    });
  });

  it("calls an action whose input fields are all optional with no input", async () => {
    const service = Brick.Service("pages");
    const input = Schema.Struct({ limit: Schema.optional(Schema.Number) });
    for (const method of ["GET", "POST"] as const)
      service.action({
        name: method.toLowerCase(),
        method,
        input,
        execute: ({ input }) => Effect.succeed(input),
      });
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    const api = createBrickClient<{
      pages: {
        get: BrickClientAction<{ limit?: number }, { limit?: number }>;
        post: BrickClientAction<{ limit?: number }, { limit?: number }>;
      };
    }>({
      baseUrl: "http://localhost",
      contract: {
        pages: {
          get: route("pages", "get", "GET", "/api/pages/get"),
          post: route("pages", "post", "POST", "/api/pages/post"),
        },
      },
      fetch: (input, init) => app.handle(new Request(input, init)),
    });
    expect(await api.pages.get()).toEqual({});
    expect(await api.pages.post()).toEqual({});
  });
});
