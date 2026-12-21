import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import { Effect, Logger, Schema } from "effect";
import * as Brick from "../src";
import { get, postJson, track } from "./helpers";

beforeEach(() => Brick.spanStore.clear());

const spanNamed = (name: string): Brick.FinishedSpan => {
  const span = Brick.spanStore.spans().find((item) => item.name === name);
  if (!span) throw new Error(`No finished span named ${name}`);
  return span;
};

function buildApp(telemetry?: boolean) {
  const users = Brick.Service("users");
  const getUser = users.action({
    name: "getUser",
    input: Schema.Struct({ id: Schema.String }),
    execute: ({ input }) =>
      Effect.gen(function* () {
        if (input.id !== "usr_42")
          return yield* new Brick.NotFound({ message: "User not found" });
        return { id: input.id };
      }),
  });
  users.action({
    name: "explode",
    execute: () => Effect.die(new Error("db down")),
  });

  const orders = Brick.Service("orders");
  orders.action({
    name: "checkout",
    input: Schema.Struct({ id: Schema.String }),
    execute: ({ input }) => getUser.run({ id: input.id }),
  });

  return track(
    Brick.App({ services: [users, orders], requestLogging: false, telemetry }),
  );
}

describe("telemetry spans", () => {
  it("records an HTTP span with the action span as its child", async () => {
    const app = buildApp(true);
    const response = await postJson(app, "/api/users/get-user", {
      id: "usr_42",
    });

    expect(response.status).toBe(200);
    const root = spanNamed("POST /api/users/get-user");
    const action = spanNamed("action users.getUser");
    expect(root.kind).toBe("server");
    expect(action.parentSpanId).toBe(root.spanId);
    expect(action.attributes["brick.action"]).toBe("getUser");
    expect(action.attributes["brick.service"]).toBe("users");
    expect(root.attributes["http.request.method"]).toBe("POST");
    expect(root.attributes["http.route"]).toBe("/api/users/get-user");
    expect(root.attributes["url.path"]).toBe("/api/users/get-user");
    expect(root.attributes["http.response.status_code"]).toBe(200);
    expect(root.status).toBe("unset");
  });

  it("hands every span to the listeners a CLI registers by name, under this package's namespace", async () => {
    const key = Symbol.for(Brick.GLOBAL_SYMBOL.spanListeners);
    expect(Brick.GLOBAL_SYMBOL.spanListeners).toStartWith("brickkit.core.");
    expect(Brick.GLOBAL_SYMBOL.spans).toStartWith("brickkit.core.");
    const heard: Brick.TelemetryRecord[] = [];
    const listener = (records: Brick.TelemetryRecord[]) =>
      heard.push(...records);
    (globalThis as Record<symbol, unknown>)[key] = new Set([listener]);
    try {
      await postJson(buildApp(true), "/api/users/get-user", { id: "usr_42" });
    } finally {
      delete (globalThis as Record<symbol, unknown>)[key];
    }
    const names = (phase: "start" | "end") =>
      heard.filter((record) => record.phase === phase).map((r) => r.name);
    expect(names("start")).toContain("POST /api/users/get-user");
    expect(names("end")).toContain("action users.getUser");
  });

  it("traces by default while a CLI listens for spans, unless the app sets telemetry: false", async () => {
    const key = Symbol.for(Brick.GLOBAL_SYMBOL.spanListeners);
    const globals = globalThis as Record<symbol, unknown>;
    expect(buildApp().definition.telemetry).toBe(false);
    globals[key] = new Set([() => {}]);
    try {
      expect(buildApp().definition.telemetry).toBe(true);
      expect(buildApp(false).definition.telemetry).toBe(false);
      await postJson(buildApp(), "/api/users/get-user", { id: "usr_42" });
    } finally {
      delete globals[key];
    }
    expect(spanNamed("action users.getUser").status).toBe("unset");
  });

  it("marks server faults on the action and request spans with the code and exception", async () => {
    const app = buildApp(true);
    const response = await postJson(app, "/api/users/explode", {});

    expect(response.status).toBe(500);
    const action = spanNamed("action users.explode");
    expect(action.status).toBe("error");
    expect(action.attributes["brick.error.code"]).toBe("INTERNAL_SERVER_ERROR");
    const exception = action.events.find((event) => event.name === "exception");
    expect(exception?.attributes["exception.message"]).toBe("db down");
    const root = spanNamed("POST /api/users/explode");
    expect(root.status).toBe("error");
    expect(root.attributes["brick.error.code"]).toBe("INTERNAL_SERVER_ERROR");
  });

  it("keeps client errors as attributes rather than span errors", async () => {
    const app = buildApp(true);
    const response = await postJson(app, "/api/users/get-user", { id: "nope" });

    expect(response.status).toBe(404);
    const action = spanNamed("action users.getUser");
    expect(action.attributes["brick.error.code"]).toBe("NOT_FOUND");
    expect(action.attributes["brick.error.status"]).toBe(404);
    expect(action.status).toBe("unset");
    expect(spanNamed("POST /api/users/get-user").status).toBe("unset");
  });

  it("records an invalid input as a client error on the action", async () => {
    const app = buildApp(true);
    expect((await postJson(app, "/api/users/get-user", {})).status).toBe(400);
    const action = spanNamed("action users.getUser");
    expect(action.attributes["brick.error.code"]).toBe("VALIDATION_FAILED");
    expect(action.status).toBe("unset");
  });

  it("records in-process calls as children of the calling action", async () => {
    const app = buildApp(true);
    const response = await postJson(app, "/api/orders/checkout", {
      id: "usr_42",
    });

    expect(response.status).toBe(200);
    const caller = spanNamed("action orders.checkout");
    const rpc = spanNamed("rpc users.getUser");
    expect(rpc.parentSpanId).toBe(caller.spanId);
    expect(rpc.attributes["brick.service"]).toBe("users");
  });

  it("records nothing unless the app opts in with telemetry: true", async () => {
    const omitted = buildApp();
    const disabled = buildApp(false);

    expect(
      (await postJson(omitted, "/api/users/get-user", { id: "usr_42" })).status,
    ).toBe(200);
    expect(
      (await postJson(disabled, "/api/users/get-user", { id: "usr_42" }))
        .status,
    ).toBe(200);
    expect(Brick.spanStore.spans()).toHaveLength(0);
  });

  it("does not record rpc spans for calls made outside a traced request", async () => {
    const users = Brick.Service("users");
    const getUser = users.action({
      name: "getUser",
      execute: () => Effect.succeed({ id: "usr_42" }),
    });
    track(
      Brick.App({ services: [users], requestLogging: false, telemetry: true }),
    );

    expect(await Effect.runPromise(getUser.run())).toEqual({ id: "usr_42" });
    expect(Brick.spanStore.spans()).toHaveLength(0);
  });

  it("does not trace the built-in routes", async () => {
    const app = buildApp(true);
    expect((await get(app, "/_health")).status).toBe(200);
    expect((await get(app, "/nowhere")).status).toBe(404);
    expect(Brick.spanStore.spans()).toHaveLength(0);
  });
});

describe("trace context", () => {
  it("continues the caller's W3C trace and returns its ids", async () => {
    const app = buildApp(true);
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const parentId = "00f067aa0ba902b7";
    const response = await postJson(
      app,
      "/api/users/get-user",
      { id: "usr_42" },
      { traceparent: `00-${traceId}-${parentId}-01` },
    );

    expect(response.status).toBe(200);
    const root = spanNamed("POST /api/users/get-user");
    expect(root.traceId).toBe(traceId);
    expect(root.parentSpanId).toBe(parentId);
    expect(response.headers.get("x-trace-id")).toBe(traceId);
    expect(response.headers.get("traceparent")).toBe(
      `00-${traceId}-${root.spanId}-01`,
    );
  });

  it("ignores a malformed traceparent", async () => {
    const app = buildApp(true);
    const response = await postJson(
      app,
      "/api/users/get-user",
      { id: "usr_42" },
      { traceparent: "garbage" },
    );
    expect(response.status).toBe(200);
    expect(spanNamed("POST /api/users/get-user").parentSpanId).toBeUndefined();
  });

  it("returns the request's trace id as x-trace-id when the caller sends none", async () => {
    const app = buildApp(true);
    const response = await postJson(app, "/api/users/get-user", {
      id: "usr_42",
    });

    const root = spanNamed("POST /api/users/get-user");
    expect(response.headers.get("x-trace-id")).toBe(root.traceId);
    expect(root.attributes["brick.trace_id"]).toBe(root.traceId);
  });

  it("keeps a client-supplied x-trace-id and records it on the span", async () => {
    const app = buildApp(true);
    const response = await postJson(
      app,
      "/api/users/get-user",
      { id: "usr_42" },
      { "x-trace-id": "client-42" },
    );

    expect(response.headers.get("x-trace-id")).toBe("client-42");
    expect(
      spanNamed("POST /api/users/get-user").attributes["brick.trace_id"],
    ).toBe("client-42");
  });
});

describe("database spans", () => {
  const database = Brick.Database("notes", { tables: {}, sqlite: ":memory:" });
  const notes = Brick.Service("notes", { database });
  notes.action({
    name: "count",
    execute: ({ ctx }) => ctx.db.all(sql`select 1 as value`).pipe(Effect.orDie),
  });

  it("records sqlite statements as children of the action that ran them", async () => {
    const app = track(
      Brick.App({ services: [notes], requestLogging: false, telemetry: true }),
    );

    expect((await postJson(app, "/api/notes/count", {})).status).toBe(200);
    const action = spanNamed("action notes.count");
    const statement = Brick.spanStore
      .spans()
      .find((span) => span.name === "SQL SELECT");
    expect(statement?.parentSpanId).toBe(action.spanId);
    expect(statement?.kind).toBe("client");
    expect(statement?.attributes["db.system"]).toBe("sqlite");
    expect(statement?.attributes["db.operation"]).toBe("SELECT");
    expect(statement?.attributes["db.statement"]).toBe("select 1 as value");
    expect(statement?.status).toBe("unset");
  });

  it("does not record statements run outside a traced request", async () => {
    await Effect.runPromise(
      Effect.flatMap(database.Database, (db) =>
        db.all(sql`select 1 as value`),
      ).pipe(
        Effect.provide(database.layer),
        Effect.provide(Brick.telemetryLayer),
      ),
    );

    expect(
      Brick.spanStore.spans().filter((span) => span.name.startsWith("SQL ")),
    ).toHaveLength(0);
  });
});

describe("outbound fetch spans", () => {
  const upstream = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/slow") await Bun.sleep(200);
      return new Response(`seen ${request.method} ${path}`, {
        status: path === "/missing" ? 404 : 200,
      });
    },
  });
  afterAll(() => upstream.stop(true));
  const base = `http://127.0.0.1:${upstream.port}`;

  function appCalling(call: () => Promise<unknown>) {
    const crm = Brick.Service("crm");
    crm.action({
      name: "search",
      execute: () => Effect.promise(call),
    });
    return track(
      Brick.App({ services: [crm], requestLogging: false, telemetry: true }),
    );
  }

  it("records method, host, path and status under the action, without query or credentials", async () => {
    const authed = base.replace("http://", "http://user:hunter2@");
    const app = appCalling(async () => {
      const response = await fetch(`${authed}/v1/search?api_key=secret`, {
        method: "post",
        headers: { authorization: "Bearer secret" },
        body: "{}",
      });
      return { text: await response.text() };
    });

    const response = await postJson(app, "/api/crm/search", {});
    expect(await response.json()).toEqual({ text: "seen POST /v1/search" });
    const action = spanNamed("action crm.search");
    const call = spanNamed(`POST 127.0.0.1:${upstream.port}/v1/search`);
    expect(call.kind).toBe("client");
    expect(call.parentSpanId).toBe(action.spanId);
    expect(call.attributes).toEqual({
      "http.request.method": "POST",
      "url.full": `${base}/v1/search`,
      "server.address": "127.0.0.1",
      "http.response.status_code": 200,
    });
    const recorded = JSON.stringify(Brick.spanStore.spans());
    expect(recorded).not.toContain("secret");
    expect(recorded).not.toContain("hunter2");
  });

  it("accepts a Request as input and marks 4xx responses as errors", async () => {
    const app = appCalling(async () => {
      const response = await fetch(
        new Request(`${base}/missing`, { method: "DELETE" }),
      );
      return { status: response.status };
    });

    await postJson(app, "/api/crm/search", {});
    const call = spanNamed(`DELETE 127.0.0.1:${upstream.port}/missing`);
    expect(call.attributes["http.response.status_code"]).toBe(404);
    expect(call.status).toBe("error");
  });

  it("records an aborted or failed fetch as an error and rethrows it", async () => {
    const app = appCalling(async () => {
      const aborted = await fetch(`${base}/slow`, {
        signal: AbortSignal.timeout(20),
      }).catch((error: Error) => error.name);
      const refused = await fetch("http://127.0.0.1:1/down").catch(
        () => "refused",
      );
      return { aborted, refused };
    });

    const response = await postJson(app, "/api/crm/search", {});
    expect(await response.json()).toEqual({
      aborted: "TimeoutError",
      refused: "refused",
    });
    for (const name of [
      `GET 127.0.0.1:${upstream.port}/slow`,
      "GET 127.0.0.1:1/down",
    ]) {
      const call = spanNamed(name);
      expect(call.status).toBe("error");
      expect(call.events.some((event) => event.name === "exception")).toBe(
        true,
      );
      expect(call.attributes["http.response.status_code"]).toBeUndefined();
    }
  });

  it("records nothing outside a traced request and patches fetch once", async () => {
    buildApp(true);
    const patched = globalThis.fetch;
    buildApp(true);
    expect(globalThis.fetch).toBe(patched);

    expect(await (await fetch(`${base}/plain`)).text()).toBe("seen GET /plain");
    expect(Brick.spanStore.spans()).toHaveLength(0);
  });
});

describe("schedule runs", () => {
  it("records a run as a root span with its outcome", async () => {
    const run = {
      schedule: "reconcile",
      trigger: "schedule",
      attempt: 1,
      slot: "2026-01-01T00:00:00.000Z",
    };
    const app = buildApp(true);
    await postJson(app, "/api/users/get-user", { id: "usr_42" });
    Brick.spanStore.clear();

    const failing = Brick.traceScheduleRun(run, Effect.fail("inboxkit down"));
    await Effect.runPromiseExit(Effect.provide(failing, Brick.telemetryLayer));
    const failed = spanNamed("schedule reconcile");
    expect(failed.parentSpanId).toBeUndefined();
    expect(failed.attributes).toMatchObject({
      "brick.schedule": "reconcile",
      "brick.schedule.trigger": "schedule",
      "brick.schedule.attempt": 1,
      "brick.schedule.slot": run.slot,
    });
  });

  it("notes a webhook delivery on the running span", async () => {
    const hooks = Brick.Service("hooks");
    hooks.action({
      name: "receive",
      execute: () => Brick.recordWebhook("stripe", "evt_1", "accepted"),
    });
    const app = track(
      Brick.App({ services: [hooks], requestLogging: false, telemetry: true }),
    );
    await postJson(app, "/api/hooks/receive", {});
    expect(spanNamed("action hooks.receive").attributes).toMatchObject({
      "brick.webhook": "stripe",
      "brick.webhook.event_id": "evt_1",
      "brick.webhook.outcome": "accepted",
    });
  });
});

describe("webhook deliveries", () => {
  const body = JSON.stringify({ id: "1" });
  const signature = (text: string) =>
    `sha256=${createHmac("sha256", "s").update(text).digest("hex")}`;
  const hooks = () => {
    const service = Brick.Service("hooks");
    service.webhook({
      name: "stripe",
      verify: Brick.hmacSignature({
        secret: "s",
        header: "x-signature",
        prefix: "sha256=",
      }),
      input: Schema.Struct({ id: Schema.String }),
      replay: false,
      execute: () => Effect.void,
    });
    return track(
      Brick.App({
        services: [service],
        requestLogging: false,
        telemetry: true,
      }),
    );
  };
  const deliver = (app: ReturnType<typeof hooks>, signed: boolean) =>
    app.handle(
      new Request("http://localhost/api/hooks/stripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature": signed ? signature(body) : "sha256=bad",
        },
        body,
      }),
    );

  it("note the webhook and what became of the delivery on the request span", async () => {
    const app = hooks();
    expect((await deliver(app, true)).status).toBe(200);
    expect(spanNamed("POST /api/hooks/stripe").attributes).toMatchObject({
      "brick.webhook": "stripe",
      "brick.webhook.outcome": "processed",
    });
    Brick.spanStore.clear();
    expect((await deliver(app, false)).status).toBe(401);
    expect(spanNamed("POST /api/hooks/stripe").attributes).toMatchObject({
      "brick.webhook": "stripe",
      "brick.webhook.outcome": "refused",
    });
  });
});

describe("the dashboard's feed", () => {
  it("emits a start and an end record for each span, as the CLI's tracer does", async () => {
    const records: Brick.TelemetryRecord[] = [];
    const stop = Brick.spanStore.subscribe((batch) => records.push(...batch));
    const app = buildApp(true);
    await postJson(app, "/api/users/get-user", { id: "usr_42" });
    stop();

    const start = records.find(
      (record) =>
        record.phase === "start" && record.name === "POST /api/users/get-user",
    );
    const end = records.find(
      (record) =>
        record.phase === "end" && record.name === "POST /api/users/get-user",
    );
    expect(start).toMatchObject({
      attributes: { "http.route": "/api/users/get-user" },
    });
    expect(end).toMatchObject({
      status: "unset",
      attributes: { "http.response.status_code": 200 },
    });
    expect(start?.spanId).toBe(end?.spanId);
    const action = records.find(
      (record) =>
        record.phase === "start" && record.name === "action users.getUser",
    );
    expect(action).toMatchObject({ parentSpanId: start?.spanId });
  });

  it("records a schedule run's Effect.log line on its span, and still prints it once", async () => {
    const key = Symbol.for(Brick.GLOBAL_SYMBOL.logsCapture);
    const log = spyOn(console, "log").mockImplementation(() => {});
    (globalThis as Record<symbol, unknown>)[key] = true;
    try {
      const run = Brick.traceScheduleRun(
        {
          schedule: "purge",
          trigger: "schedule",
          attempt: 1,
          slot: "2026-01-01T00:00:00.000Z",
        },
        Effect.log("purged 3"),
      );
      await Effect.runPromise(
        run.pipe(
          Effect.provide(Brick.telemetryLayer),
          Effect.provide(Logger.layer([Brick.brickLogger])),
        ),
      );
      expect(
        log.mock.calls.filter((call) => call.includes("purged 3")),
      ).toEqual([["[INFO]", "purged 3"]]);
    } finally {
      delete (globalThis as Record<symbol, unknown>)[key];
      log.mockRestore();
    }
    const logs = spanNamed("schedule purge").events.filter(
      (event) => event.name === "log",
    );
    expect(logs.map((event) => event.attributes)).toEqual([
      { "log.level": "info", "log.message": "purged 3" },
    ]);
  });

  it("turns Effect.log lines into span events while a dashboard collects logs", async () => {
    const key = Symbol.for(Brick.GLOBAL_SYMBOL.logsCapture);
    const chatty = Brick.Service("chatty");
    chatty.action({
      name: "talk",
      execute: () =>
        Effect.gen(function* () {
          yield* Effect.log("hello", { id: 7 });
          yield* Effect.logWarning("careful");
        }),
    });
    const app = track(
      Brick.App({ services: [chatty], requestLogging: false, telemetry: true }),
    );
    (globalThis as Record<symbol, unknown>)[key] = true;
    try {
      await postJson(
        app,
        "/api/chatty/talk",
        {},
        { "x-request-id": "req_mine", "x-trace-id": "tr_mine" },
      );
    } finally {
      delete (globalThis as Record<symbol, unknown>)[key];
    }
    const logs = spanNamed("action chatty.talk").events.filter(
      (event) => event.name === "log",
    );
    expect(logs.map((event) => event.attributes)).toEqual([
      {
        "log.level": "info",
        "log.message": "hello { id: 7 }",
      },
      {
        "log.level": "warn",
        "log.message": "careful",
      },
    ]);
  });
});
