import { describe, expect, it } from "bun:test";
import { Effect, Fiber, Schema, Stream } from "effect";
import { decodeEvent, eventStream } from "../dashboard/events";
import {
  DashboardSnapshotCodec,
  HistoryFacetsCodec,
  TraceSummaryCodec,
} from "../dashboard/schema";
import { initialState, reduce } from "../dashboard/state";

const trace = {
  traceId: "t1",
  name: "GET /a",
  method: "GET",
  route: "/a",
  httpStatus: 200,
  generation: 1,
  startMs: 10,
  endMs: 50,
  durationMs: 40,
  status: "ok",
  truncated: false,
  spans: [
    {
      spanId: "s1",
      name: "GET /a",
      startMs: 10,
      endMs: 50,
      status: "ok",
      attributes: { "http.route": "/a", count: 2, ok: true },
      events: [
        { name: "log", timeMs: 20, attributes: { "log.level": "info" } },
      ],
    },
  ],
};

const snapshot = {
  traces: [trace],
  jobs: [],
  failures: [],
  reloads: [],
  architecture: null,
  api: null,
  docs: null,
  inspector: false,
  canRestart: true,
  historyDays: 7,
  mode: "dev",
  hiddenViews: [],
  extension: null,
};

const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect);

describe("the protocol's Schemas", () => {
  it("decode what the server sends", () => {
    const decoded = Schema.decodeUnknownSync(TraceSummaryCodec)(trace);
    expect(decoded.spans[0]!.attributes["count"]).toBe(2);
    expect(
      Schema.decodeUnknownSync(DashboardSnapshotCodec)(snapshot).mode,
    ).toBe("dev");
  });

  it("refuse a field of the wrong type, and an unknown view or outcome", () => {
    expect(() =>
      Schema.decodeUnknownSync(TraceSummaryCodec)({ ...trace, startMs: "10" }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(TraceSummaryCodec)({
        ...trace,
        status: "weird",
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(DashboardSnapshotCodec)({
        ...snapshot,
        hiddenViews: ["nope"],
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(HistoryFacetsCodec)({
        outcome: [{ value: "ok" }],
      }),
    ).toThrow();
  });
});

describe("decodeEvent", () => {
  it("decodes a snapshot, a telemetry event and the extension build", async () => {
    expect(
      await run(decodeEvent("snapshot", JSON.stringify(snapshot))),
    ).toMatchObject({
      _tag: "Snapshot",
    });
    expect(
      await run(decodeEvent("trace", JSON.stringify({ type: "trace", trace }))),
    ).toMatchObject({ _tag: "Telemetry", event: { type: "trace" } });
    expect(
      await run(decodeEvent("extension", JSON.stringify({ revision: 2 }))),
    ).toEqual({
      _tag: "Extension",
      build: { revision: 2 },
    });
    expect(await run(decodeEvent("extension", "null"))).toEqual({
      _tag: "Extension",
      build: null,
    });
  });

  it("reports a malformed event instead of failing", async () => {
    expect(await run(decodeEvent("snapshot", "{"))).toMatchObject({
      _tag: "Malformed",
      name: "snapshot",
    });
    expect(
      await run(
        decodeEvent("trace", JSON.stringify({ type: "trace", trace: {} })),
      ),
    ).toMatchObject({ _tag: "Malformed" });
  });
});

describe("eventStream", () => {
  class FakeSource {
    listeners = new Map<string, (event: MessageEvent<string>) => void>();
    onopen: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    closed = false;
    addEventListener(
      name: string,
      listener: (event: MessageEvent<string>) => void,
    ) {
      this.listeners.set(name, listener);
    }
    send(name: string, data: unknown) {
      this.listeners.get(name)!({
        data: JSON.stringify(data),
      } as MessageEvent<string>);
    }
    close() {
      this.closed = true;
    }
  }

  it("turns server-sent events into decoded events, and closes the source when stopped", async () => {
    const source = new FakeSource();
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* eventStream("/api/events", () => source).pipe(
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.sleep(5);
        source.onopen?.(new Event("open"));
        source.send("snapshot", snapshot);
        source.send("trace", {
          type: "trace",
          trace: { ...trace, traceId: "t2" },
        });
        return yield* Fiber.join(fiber);
      }),
    );
    expect(events.map((event) => event._tag)).toEqual([
      "Connection",
      "Snapshot",
      "Telemetry",
    ]);
    expect(source.closed).toBe(true);

    // Reduced the way the provider reduces them.
    let state = initialState;
    for (const event of events) {
      if (event._tag === "Snapshot")
        state = reduce(state, { type: "snapshot", snapshot: event.snapshot });
      if (event._tag === "Telemetry") state = reduce(state, event.event);
    }
    expect(state.traces.map((item) => item.traceId)).toEqual(["t2", "t1"]);
  });
});
