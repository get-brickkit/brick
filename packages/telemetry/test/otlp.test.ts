import {
  afterEach,
  describe,
  expect,
  it,
  onTestFinished,
  spyOn,
} from "bun:test";
import { Effect, Schema } from "effect";
import * as Brick from "../../core/src";
import { waitFor } from "../../core/test/events-helpers";
import { postJson } from "../../core/test/helpers";
import { recordSpans } from "../../core/test/record-spans";
import { rawSocket } from "../../sockets/src";
import { telemetry, type TelemetryOptions } from "../src";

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
  const received: { headers: Headers; service: unknown; spans: Span[] }[] = [];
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
        service: body.resourceSpans[0]?.resource.attributes.find(
          ({ key }) => key === "service.name",
        )?.value,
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

/** An app with `telemetry(options)` in `use`, or without the package. */
function app(options?: TelemetryOptions) {
  const users = Brick.Service("users");
  users.action({
    name: "getUser",
    input: Schema.Struct({ id: Schema.String }),
    execute: ({ input }) => Effect.succeed({ id: input.id }),
  });
  const instance = Brick.App({
    services: [users],
    requestLogging: false,
    ...(options && { use: [telemetry(options)] }),
  });
  stops.push(() => instance.stop());
  return instance;
}

describe("telemetry over OTLP", () => {
  it.each([
    ["no name", {}, "unknown_service"],
    ["OTEL_SERVICE_NAME", { OTEL_SERVICE_NAME: "from-env" }, "from-env"],
    [
      "OTEL_RESOURCE_ATTRIBUTES",
      { OTEL_RESOURCE_ATTRIBUTES: "service.name=from-attributes" },
      "from-attributes",
    ],
  ])("names the service with only a url and %s", async (_, given, name) => {
    const sink = collector();
    const {
      OTEL_SERVICE_NAME: _name,
      OTEL_RESOURCE_ATTRIBUTES: _attributes,
      ...env
    } = process.env;
    // Effect reads the variables once per process.
    const child = Bun.spawn(
      [process.execPath, `${import.meta.dir}/fixtures/from-env.ts`],
      { env: { ...env, ...given, ONLY_URL: sink.url }, stderr: "inherit" },
    );
    expect(await child.exited).toBe(0);
    expect(sink.received[0]!.service).toEqual({ stringValue: name });
  });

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

  // In a process of its own: the variables are read once.
  it("reads where to send from the OTEL_* variables", async () => {
    const sink = collector();
    const child = Bun.spawn(
      [process.execPath, `${import.meta.dir}/fixtures/from-env.ts`],
      {
        env: {
          ...process.env,
          OTEL_TRACES_EXPORTER: "otlp",
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: sink.url,
          OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=from-env",
          OTEL_SERVICE_NAME: "orders-env",
        },
        stderr: "inherit",
      },
    );
    expect(await child.exited).toBe(0);
    expect(sink.spans().map((span) => span.name)).toContain(
      "action users.getUser",
    );
    expect(sink.received[0]!.headers.get("x-api-key")).toBe("from-env");
  });

  it("reads the OTEL_* variables without a name for the service", async () => {
    const sink = collector();
    const {
      OTEL_SERVICE_NAME: _name,
      OTEL_RESOURCE_ATTRIBUTES: _attributes,
      ...env
    } = process.env;
    const child = Bun.spawn(
      [process.execPath, `${import.meta.dir}/fixtures/from-env.ts`],
      {
        env: {
          ...env,
          OTEL_TRACES_EXPORTER: "otlp",
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: sink.url,
        },
        stderr: "inherit",
      },
    );
    expect(await child.exited).toBe(0);
    expect(sink.received[0]!.service).toEqual({
      stringValue: "unknown_service",
    });
  });

  it("is off without the package, also while spans are recorded", async () => {
    const fetched = spyOn(globalThis, "fetch");
    onTestFinished(recordSpans());
    const instance = app();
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
      use: [
        telemetry({
          otlp: {
            url: sink.url,
            resource: { serviceName: "calls-api" },
            exportInterval: "50 millis",
          },
        }),
      ],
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
