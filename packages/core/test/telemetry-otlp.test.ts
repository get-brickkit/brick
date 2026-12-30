import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { waitFor } from "./events-helpers";
import { postJson } from "./helpers";
import { rawSocket } from "../../sockets/src";

type Span = {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  attributes: { key: string; value: Record<string, unknown> }[];
};

const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  Brick.spanStore.clear();
});

/** An OTLP/HTTP endpoint that keeps the spans it is sent. */
function collector() {
  const received: { headers: Headers; spans: Span[] }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as {
        resourceSpans: {
          resource: { attributes: { key: string; value: unknown }[] };
          scopeSpans: { spans: Span[] }[];
        }[];
      };
      received.push({
        headers: request.headers,
        spans: body.resourceSpans.flatMap((resource) =>
          resource.scopeSpans.flatMap((scope) => scope.spans),
        ),
      });
      return new Response("{}");
    },
  });
  stops.push(() => server.stop(true));
  return {
    url: `http://127.0.0.1:${server.port}/v1/traces`,
    spans: () => received.flatMap((item) => item.spans),
    received,
  };
}

function app(telemetry: boolean | Brick.TelemetryOptions) {
  const users = Brick.Service("users");
  users.action({
    name: "getUser",
    input: Schema.Struct({ id: Schema.String }),
    execute: ({ input }) => Effect.succeed({ id: input.id }),
  });
  const instance = Brick.App({
    services: [users],
    requestLogging: false,
    telemetry,
  });
  stops.push(() => instance.stop());
  return instance;
}

describe("telemetry over OTLP", () => {
  it("exports the spans Brick records, under the same ids, to the endpoint", async () => {
    const sink = collector();
    const instance = app({
      otlp: {
        url: sink.url,
        headers: { "x-api-key": "secret" },
        resource: { serviceName: "orders-api" },
        exportInterval: "50 millis",
      },
    });
    expect(
      (await postJson(instance, "/api/users/get-user", { id: "1" })).status,
    ).toBe(200);
    await waitFor(
      () =>
        ["POST /api/users/get-user", "action users.getUser"].every((name) =>
          sink.spans().some((span) => span.name === name),
        ),
      5000,
    );

    const [request, action] = [
      "POST /api/users/get-user",
      "action users.getUser",
    ].map((name) => sink.spans().find((span) => span.name === name)!) as [
      Span,
      Span,
    ];
    expect(action.parentSpanId).toBe(request.spanId);
    expect(action.traceId).toBe(request.traceId);
    // The store holds the same spans, under the same ids.
    const stored = Brick.spanStore
      .spans()
      .find((span) => span.name === request.name)!;
    expect([stored.traceId, stored.spanId]).toEqual([
      request.traceId,
      request.spanId,
    ]);
    expect(
      action.attributes.find((attribute) => attribute.key === "brick.service")
        ?.value,
    ).toEqual({ stringValue: "users" });
    expect(sink.received[0]!.headers.get("x-api-key")).toBe("secret");
    // Sending a batch is not itself traced, or the exporter would feed on itself.
    await Bun.sleep(150);
    expect(
      sink.spans().filter((span) => span.name.includes("/v1/traces")),
    ).toEqual([]);
  });

  it("sends nothing without an endpoint when told to read the environment", async () => {
    const saved = { ...process.env };
    for (const key of Object.keys(process.env))
      if (key.startsWith("OTEL_")) delete process.env[key];
    const fetched = spyOn(globalThis, "fetch");
    try {
      const instance = app({ otlp: true });
      expect(
        (await postJson(instance, "/api/users/get-user", { id: "1" })).status,
      ).toBe(200);
      // Brick's own store still has the span.
      expect(
        Brick.spanStore
          .spans()
          .some((span) => span.name === "action users.getUser"),
      ).toBe(true);
      // Stopping flushes whatever the exporter holds.
      await instance.stop();
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
      Object.assign(process.env, saved);
    }
  });

  it("is off unless asked for", async () => {
    const fetched = spyOn(globalThis, "fetch");
    const instance = app(true);
    await postJson(instance, "/api/users/get-user", { id: "1" });
    // Stopping flushes whatever an exporter would hold.
    await instance.stop();
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("raw socket spans over OTLP", () => {
  it("exports the connection span", async () => {
    const sink = collector();
    const calls = Brick.Service("calls");
    rawSocket(calls, {
      name: "media",
      message: ({ data, socket }) => socket.send(String(data)),
    });
    const instance = Brick.App({
      services: [calls],
      requestLogging: false,
      telemetry: {
        otlp: {
          url: sink.url,
          resource: { serviceName: "calls-api" },
          exportInterval: "50 millis",
        },
      },
    });
    stops.push(() => instance.stop(true));
    const port = instance.listen(0).port;
    const ws = new WebSocket(`ws://localhost:${port}/api/calls/media`);
    await new Promise((resolve) => ws.addEventListener("open", resolve));
    ws.close();
    await waitFor(
      () => sink.spans().some((span) => span.name === "socket calls.media"),
      5000,
    );
  });
});
