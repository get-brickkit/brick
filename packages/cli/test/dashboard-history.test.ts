import { afterEach, describe, expect, it } from "bun:test";
import { Query } from "@effect/ui";
import { Effect, Layer, Option } from "effect";
import { ApiError, DashboardApi } from "../dashboard/api";
import { NO_FILTERS } from "../dashboard/filters";
import {
  RANGES,
  RANGE_CHOICES,
  activityOf,
  historyArgs,
  rangeMs,
  storeChoice,
  storedChoice,
  windowOf,
} from "../dashboard/history";
import { HistoryFacets } from "../dashboard/queries/HistoryFacets";
import { HistoryTrace } from "../dashboard/queries/HistoryTrace";
import { HistoryTraces } from "../dashboard/queries/HistoryTraces";
import { HISTORY_PAGE_SIZE } from "../src/dashboard-protocol";
import type { HistoryTrace as Row } from "../src/dashboard-protocol";

const row = (id: number): Row => ({
  traceId: `t${id}`,
  name: "GET /a",
  endpoint: "GET /a",
  generation: 1,
  startMs: 1000 + id,
  status: "ok",
  truncated: false,
});

/** A `DashboardApi` whose history holds `count` requests and records what it was asked. */
function fakeApi(count: number) {
  const calls: { endpoint: string; params: string }[] = [];
  const api = {
    history: (endpoint: string, params: URLSearchParams) => {
      calls.push({ endpoint, params: params.toString() });
      if (endpoint === "traces") {
        const offset = Number(params.get("offset") ?? 0);
        const limit = Number(params.get("limit") ?? HISTORY_PAGE_SIZE);
        return Effect.succeed({
          total: count,
          traces: Array.from(
            { length: Math.max(0, Math.min(limit, count - offset)) },
            (_, index) => row(offset + index),
          ),
        });
      }
      if (endpoint === "facets")
        return Effect.succeed({
          outcome: [{ value: "ok", count }],
          method: [],
          service: [],
          endpoint: [],
        });
      return Effect.fail(
        new ApiError({ url: endpoint, message: "no such query" }),
      );
    },
    historyTrace: (traceId: string) =>
      traceId === "gone"
        ? Effect.fail(
            new ApiError({ url: traceId, status: 404, message: "404" }),
          )
        : Effect.succeed({ ...row(1), traceId, spans: [] }),
  };
  return { calls, layer: Layer.succeed(DashboardApi, api as never) };
}

const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> =>
  Effect.runPromise(effect);

describe("history time", () => {
  it("keeps the pure range helpers", () => {
    expect(RANGES.map((range) => range.value)).toEqual([
      "1h",
      "24h",
      "7d",
      "30d",
      "90d",
    ]);
    expect(rangeMs("24h")).toBe(86_400_000);
    expect(RANGE_CHOICES[0]).toBe("live");
  });

  it("ends a moving window at the anchor and keeps a fixed one", () => {
    expect(windowOf(1000, null, 5000)).toEqual({ from: 4000, to: 5000 });
    expect(windowOf(1000, { from: 1, to: 2 }, 5000)).toEqual({
      from: 1,
      to: 2,
    });
  });

  it("keys history by window, filters and revision", () => {
    const window = { from: 10, to: 20 };
    const first = historyArgs(window, NO_FILTERS, 0);
    expect(new URLSearchParams(first.params).get("from")).toBe("10");
    expect(first.params).not.toContain("limit");
    expect(historyArgs(window, NO_FILTERS, 1)).not.toEqual(first);
    expect(
      historyArgs(window, { ...NO_FILTERS, query: " x " }, 0).params,
    ).toContain("q=x");
  });

  it("changes its activity when the app finishes or starts a request", () => {
    const a = activityOf([{ traceId: "1", status: "running" }]);
    expect(activityOf([{ traceId: "1", status: "ok" }])).not.toBe(a);
    expect(
      activityOf([
        { traceId: "2", status: "running" },
        { traceId: "1", status: "ok" },
      ]),
    ).not.toBe(a);
    expect(activityOf([{ traceId: "1", status: "running" }])).toBe(a);
  });
});

describe("storedChoice", () => {
  const original = (globalThis as { localStorage?: unknown }).localStorage;
  afterEach(() => {
    (globalThis as { localStorage?: unknown }).localStorage = original;
  });

  it("returns a kept choice that is still offered, else the fallback", () => {
    const data = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
    };
    expect(storedChoice("k", RANGE_CHOICES, "live")).toBe("live");
    storeChoice("k", "7d");
    expect(storedChoice("k", RANGE_CHOICES, "live")).toBe("7d");
    storeChoice("k", "forever");
    expect(storedChoice("k", RANGE_CHOICES, "live")).toBe("live");
  });

  it("survives a localStorage that throws", () => {
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(storedChoice("k", RANGE_CHOICES, "24h")).toBe("24h");
    expect(() => storeChoice("k", "7d")).not.toThrow();
  });
});

describe("history queries", () => {
  const args = historyArgs({ from: 1, to: 2 }, NO_FILTERS, 0);

  it("loads a page at a time, appending, until the total is reached", async () => {
    const { calls, layer } = fakeApi(HISTORY_PAGE_SIZE + 30);
    const pages = await run(
      Effect.gen(function* () {
        yield* HistoryTraces.get(args);
        const loaded = yield* HistoryTraces.loadMore(args);
        return loaded;
      }).pipe(
        Effect.provide(HistoryTraces.layer),
        Effect.provide(layer),
        Effect.provide(Query.layer()),
      ),
    );
    expect(pages.pages.map((page) => page.traces.length)).toEqual([
      HISTORY_PAGE_SIZE,
      30,
    ]);
    expect(pages.hasMore).toBe(false);
    expect(
      calls.map((call) => new URLSearchParams(call.params).get("offset")),
    ).toEqual(["0", String(HISTORY_PAGE_SIZE)]);
    // The window and filters travel with every page.
    expect(calls.every((call) => call.params.includes("from=1"))).toBe(true);
  });

  it("has no next page when everything fits in the first", async () => {
    const { layer } = fakeApi(3);
    const pages = await run(
      HistoryTraces.get(args).pipe(
        Effect.provide(HistoryTraces.layer),
        Effect.provide(layer),
        Effect.provide(Query.layer()),
      ),
    );
    expect(HistoryTraces.items(pages).map((item) => item.traceId)).toEqual([
      "t0",
      "t1",
      "t2",
    ]);
  });

  it("decodes counts and one stored request, and fails a missing one as an ApiError", async () => {
    const { layer } = fakeApi(5);
    const services = Layer.mergeAll(HistoryFacets.layer, HistoryTrace.layer);
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(services),
        Effect.provide(layer),
        Effect.provide(Query.layer()),
      ) as Effect.Effect<A, E, never>;
    expect(
      (await run(provide(HistoryFacets.get(args)))).outcome[0]?.count,
    ).toBe(5);
    expect(
      (await run(provide(HistoryTrace.get({ traceId: "abc" })))).traceId,
    ).toBe("abc");
    const failure = await run(
      provide(HistoryTrace.get({ traceId: "gone" })).pipe(Effect.flip),
    );
    expect(failure).toBeInstanceOf(ApiError);
    expect(
      Option.fromNullishOr((failure as ApiError).status).pipe(Option.getOrNull),
    ).toBe(404);
  });
});
