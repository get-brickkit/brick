import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { DashboardApi, type DashboardApiShape } from "../dashboard/api";
import {
  exportUrl,
  mergeFacets,
  mergeSummary,
  mergeTraces,
  mergeVolume,
} from "../dashboard/peers";
import { initialState, reduce, reducePeer } from "../dashboard/state";
import { startDevDashboard, type DevDashboard } from "../src/dev-dashboard";
import { DevTelemetryStore } from "../src/dev-telemetry-store";
import {
  LIVE_LIMITS,
  type DashboardSnapshot,
  type HistoryTrace,
  type TraceSummary,
} from "../src/dashboard-protocol";

const row = (
  traceId: string,
  startMs: number,
  durationMs = 1,
): HistoryTrace => ({
  traceId,
  name: "GET /x",
  endpoint: "GET /x",
  generation: 1,
  startMs,
  durationMs,
  status: "ok",
  truncated: false,
});

const trace = (traceId: string, startMs: number): TraceSummary => ({
  ...row(traceId, startMs),
  spans: [],
});

const snapshot = (
  traces: TraceSummary[],
  extra: Partial<DashboardSnapshot> = {},
): DashboardSnapshot => ({
  traces,
  failures: [],
  reloads: [],
  architecture: null,
  api: null,
  docs: null,
  inspector: false,
  canRestart: false,
  historyDays: 0,
  mode: "production",
  hiddenViews: [],
  extension: null,
  ...extra,
});

describe("merging history across instances", () => {
  it("interleaves each instance's rows by the sort, tags them, and pages over the whole", () => {
    const merged = mergeTraces(
      [
        {
          instance: "us",
          value: {
            total: 3,
            traces: [row("u3", 30), row("u2", 20), row("u1", 10)],
          },
        },
        {
          instance: "india",
          value: { total: 2, traces: [row("i2", 25), row("i1", 5)] },
        },
      ],
      "recent",
      1,
      3,
    );
    expect(merged.total).toBe(5);
    expect(merged.traces.map((item) => [item.traceId, item.instance])).toEqual([
      ["i2", "india"],
      ["u2", "us"],
      ["u1", "us"],
    ]);
    expect(merged.down).toBeUndefined();

    const slowest = mergeTraces(
      [
        { instance: "us", value: { total: 1, traces: [row("u", 1, 50)] } },
        { instance: "india", value: { total: 1, traces: [row("i", 2, 90)] } },
      ],
      "slowest",
      0,
      10,
    );
    expect(slowest.traces.map((item) => item.traceId)).toEqual(["i", "u"]);
  });

  it("leaves out a peer that did not answer and names it, without failing the rest", () => {
    const merged = mergeTraces(
      [
        { instance: "us", value: { total: 1, traces: [row("u", 1)] } },
        { instance: "india" },
      ],
      "recent",
      0,
      100,
    );
    expect(merged).toEqual({
      total: 1,
      traces: [{ ...row("u", 1), instance: "us" }],
      down: ["india"],
    });
    expect(
      mergeSummary([
        {
          instance: "us",
          value: {
            total: 4,
            clientErrors: 1,
            serverErrors: 0,
            medianMs: 10,
            p95Ms: 40,
          },
        },
        { instance: "india" },
      ]).total,
    ).toBe(4);
  });

  it("adds up totals, weights the median and keeps the worst p95", () => {
    expect(
      mergeSummary([
        {
          instance: "us",
          value: {
            total: 3,
            clientErrors: 1,
            serverErrors: 1,
            medianMs: 10,
            p95Ms: 40,
          },
        },
        {
          instance: "india",
          value: {
            total: 1,
            clientErrors: 0,
            serverErrors: 2,
            medianMs: 50,
            p95Ms: 300,
          },
        },
      ]),
    ).toEqual({
      total: 4,
      clientErrors: 1,
      serverErrors: 3,
      medianMs: 20,
      p95Ms: 300,
    });
  });

  it("adds up facet counts over the chosen instances, and counts every instance", () => {
    const facets = (
      outcome: [string, number][],
      method: [string, number][],
    ) => ({
      outcome: outcome.map(([value, count]) => ({ value, count })),
      method: method.map(([value, count]) => ({ value, count })),
      service: [],
      endpoint: [],
    });
    const answers = [
      {
        instance: "us",
        value: facets(
          [
            ["ok", 5],
            ["server", 1],
          ],
          [["GET", 6]],
        ),
      },
      {
        instance: "india",
        value: facets(
          [["ok", 2]],
          [
            ["GET", 1],
            ["POST", 1],
          ],
        ),
      },
    ];
    expect(mergeFacets(answers, [], [])).toMatchObject({
      method: [
        { value: "GET", count: 7 },
        { value: "POST", count: 1 },
      ],
      instance: [
        { value: "us", count: 6 },
        { value: "india", count: 2 },
      ],
    });
    // India chosen: the other facets count only its rows; the instance facet
    // still counts both, through the outcome filter.
    expect(mergeFacets(answers, ["india"], ["server"])).toMatchObject({
      method: [
        { value: "GET", count: 1 },
        { value: "POST", count: 1 },
      ],
      instance: [
        { value: "us", count: 1 },
        { value: "india", count: 0 },
      ],
    });
  });

  it("adds up volume bucket by bucket", () => {
    expect(
      mergeVolume([
        { instance: "us", value: [{ start: 0, ok: 1, client: 0, server: 2 }] },
        { instance: "india" },
        { instance: "eu", value: [{ start: 0, ok: 3, client: 1, server: 0 }] },
      ]),
    ).toEqual([{ start: 0, ok: 4, client: 1, server: 2 }]);
  });
});

describe("live data from peers", () => {
  const local = reduce(initialState, {
    type: "snapshot",
    snapshot: snapshot([trace("u1", 10)], { instance: "us", peers: ["india"] }),
  });

  it("tags rows only when peers share the view", () => {
    const alone = reduce(initialState, {
      type: "snapshot",
      snapshot: snapshot([trace("a", 1)], { instance: "us", peers: [] }),
    });
    expect(alone.traces[0]!.instance).toBeUndefined();
    expect(local.traces[0]!.instance).toBe("us");
  });

  it("merges a peer's snapshot and events beside this instance's own, newest first", () => {
    let state = reducePeer(local, "india", {
      type: "snapshot",
      snapshot: snapshot([trace("i1", 5)]),
    });
    state = reducePeer(state, "india", {
      type: "trace",
      trace: trace("i2", 20),
    });
    state = reduce(state, { type: "trace", trace: trace("u2", 15) });
    expect(state.traces.map((item) => [item.traceId, item.instance])).toEqual([
      ["i2", "india"],
      ["u2", "us"],
      ["u1", "us"],
      ["i1", "india"],
    ]);
    // A reconnect's snapshot replaces only that peer's rows.
    state = reducePeer(state, "india", {
      type: "snapshot",
      snapshot: snapshot([trace("i3", 1)]),
    });
    expect(state.traces.map((item) => item.traceId)).toEqual([
      "u2",
      "u1",
      "i3",
    ]);
    // And this instance's own snapshot leaves the peer's alone.
    state = reduce(state, {
      type: "snapshot",
      snapshot: snapshot([trace("u9", 0)], {
        instance: "us",
        peers: ["india"],
      }),
    });
    expect(state.traces.map((item) => item.traceId)).toEqual(["i3", "u9"]);
  });

  it("keeps each instance's own limit, so a busy one does not push out a quiet one", () => {
    let state = reducePeer(local, "india", {
      type: "snapshot",
      snapshot: snapshot([trace("i1", 0)]),
    });
    for (let index = 1; index <= LIVE_LIMITS.traces + 5; index++)
      state = reduce(state, {
        type: "trace",
        trace: trace(`u${index}`, index),
      });
    const of = (name: string) =>
      state.traces.filter((item) => item.instance === name).length;
    expect(of("us")).toBe(LIVE_LIMITS.traces);
    expect(of("india")).toBe(1);
  });

  it("keys failures by instance, as each process numbers its own", () => {
    const failure = {
      id: 1,
      at: 5,
      phase: "request" as const,
      code: "E",
      message: "m",
      generation: 1,
    };
    let state = reduce(local, { type: "failure", failure });
    state = reducePeer(state, "india", { type: "failure", failure });
    expect(state.failures.map((item) => item.instance).sort()).toEqual([
      "india",
      "us",
    ]);
  });

  it("marks a peer down when its stream drops, and ignores its architecture", () => {
    let state = reducePeer(local, "india", {
      type: "connection",
      connected: false,
    });
    expect(state.peersUp).toEqual({ india: false });
    expect(state.connected).toBe(local.connected);
    state = reducePeer(state, "india", { type: "inspector", inspector: true });
    expect(state.inspector).toBe(local.inspector);
  });
});

describe("the peer relay", () => {
  const token = "peer-token-0123456789";
  let peer: ReturnType<typeof Bun.serve> | undefined;
  let dashboard: DevDashboard | undefined;
  afterEach(() => {
    dashboard?.stop();
    void peer?.stop(true);
  });

  async function setup(peers: { name: string; url: string }[]) {
    dashboard = await startDevDashboard({
      port: 0,
      store: new DevTelemetryStore(),
      mode: "production",
      instance: "us",
      peers: peers.map((item) => ({ ...item, token })),
    });
    return `http://localhost:${dashboard.port}`;
  }

  it("reads a peer's history with its token and none of the browser's credentials", async () => {
    const seen: Record<string, string | null>[] = [];
    peer = Bun.serve({
      port: 0,
      fetch(request) {
        seen.push({
          path: new URL(request.url).pathname + new URL(request.url).search,
          authorization: request.headers.get("authorization"),
          cookie: request.headers.get("cookie"),
        });
        return Response.json({ total: 0, traces: [] });
      },
    });
    const base = await setup([
      { name: "india", url: `http://localhost:${peer.port}` },
    ]);
    const state = await (await fetch(`${base}/api/state`)).json();
    expect(state).toMatchObject({ instance: "us", peers: ["india"] });
    expect(JSON.stringify(state)).not.toContain(token);

    const response = await fetch(
      `${base}/api/peers/india/api/history/traces?from=1`,
      {
        headers: { cookie: "session=secret", authorization: "Bearer mine" },
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ total: 0, traces: [] });
    expect(seen).toEqual([
      {
        path: "/api/history/traces?from=1",
        authorization: `Bearer ${token}`,
        cookie: null,
      },
    ]);
  });

  it("relays only reads of the peer's events and history", async () => {
    let asked = 0;
    peer = Bun.serve({
      port: 0,
      fetch: () => {
        asked++;
        return new Response("ok");
      },
    });
    const base = await setup([
      { name: "india", url: `http://localhost:${peer.port}` },
    ]);
    for (const path of [
      "/api/peers/india/api/schedules/nightly",
      "/api/peers/india/api/state",
      "/api/peers/india/mcp",
      "/api/peers/eu/api/history/traces",
    ])
      expect((await fetch(`${base}${path}`)).status).toBe(404);
    expect(
      (
        await fetch(`${base}/api/peers/india/api/history/traces`, {
          method: "POST",
        })
      ).status,
    ).toBe(404);
    expect(asked).toBe(0);
  });

  it("passes on a slow export whole, with its file name", async () => {
    peer = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("a,b\n"));
              // Longer than the relay waits for a peer to start answering.
              await Bun.sleep(5500);
              controller.enqueue(new TextEncoder().encode("1,2\n"));
              controller.close();
            },
          }),
          {
            headers: {
              "content-type": "text/csv; charset=utf-8",
              "content-disposition":
                'attachment; filename="brick-requests.csv"',
            },
          },
        ),
    });
    const base = await setup([
      { name: "india", url: `http://localhost:${peer.port}` },
    ]);
    const response = await fetch(`${base}/api/peers/india/api/history/export`);
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="brick-requests.csv"',
    );
    expect(await response.text()).toBe("a,b\n1,2\n");
  }, 10_000);

  it("answers 502 for a peer that is down or refuses, without its sign-in prompt", async () => {
    peer = Bun.serve({
      port: 0,
      fetch: () =>
        new Response("no", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="Brick"' },
        }),
    });
    const base = await setup([
      { name: "india", url: `http://localhost:${peer.port}` },
      { name: "gone", url: "http://127.0.0.1:9" },
    ]);
    const refused = await fetch(`${base}/api/peers/india/api/history/summary`);
    expect(refused.status).toBe(502);
    expect(refused.headers.get("www-authenticate")).toBeNull();
    expect(await refused.text()).toBe("india answered 401.");
    const down = await fetch(`${base}/api/peers/gone/api/events`);
    expect(down.status).toBe(502);
    expect(await down.text()).toBe("Could not reach gone.");
  });
});

describe("DashboardApi over several instances", () => {
  const run = <A, E>(
    respond: (url: URL) => Response,
    use: (api: DashboardApiShape) => Effect.Effect<A, E>,
  ) =>
    Effect.runPromise(
      DashboardApi.use(use).pipe(
        Effect.provide(
          DashboardApi.layerHttp.pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      respond(new URL(request.url)),
                    ),
                  ),
                ).pipe(
                  HttpClient.mapRequest(
                    HttpClientRequest.prependUrl("http://dashboard"),
                  ),
                ),
              ),
            ),
          ),
        ),
      ) as Effect.Effect<A, E>,
    );

  const state = () =>
    Response.json(snapshot([], { instance: "us", peers: ["india", "eu"] }));

  it("asks every instance, merges what answers, and names the one that is down", async () => {
    const asked: string[] = [];
    const page = await run(
      (url) => {
        asked.push(url.pathname + url.search);
        if (url.pathname === "/api/state") return state();
        if (url.pathname.startsWith("/api/peers/eu/"))
          return new Response("Could not reach eu.", { status: 502 });
        const india = url.pathname.startsWith("/api/peers/india/");
        return Response.json({
          total: 1,
          traces: [row(india ? "i" : "u", india ? 2 : 1)],
        });
      },
      (api) =>
        api.history(
          "traces",
          new URLSearchParams("from=0&to=9&limit=100&offset=0"),
        ),
    );
    expect(page).toEqual({
      total: 2,
      traces: [
        { ...row("i", 2), instance: "india" },
        { ...row("u", 1), instance: "us" },
      ],
      down: ["eu"],
    });
    expect(asked).toContain(
      "/api/peers/india/api/history/traces?from=0&to=9&limit=100&offset=0",
    );
  });

  it("reads a deep page in chunks, as each answer holds at most 500 rows", async () => {
    // Each instance has 700 rows, newest first, and caps an answer at 500 as the server does.
    const rowsOf = (prefix: string, start: number) =>
      Array.from({ length: 700 }, (_, index) =>
        row(`${prefix}${index}`, start - index * 2),
      );
    const stored: Record<string, HistoryTrace[]> = {
      us: rowsOf("u", 10_000),
      india: rowsOf("i", 9_999),
    };
    const page = await run(
      (url) => {
        if (url.pathname === "/api/state") return state();
        if (url.pathname.startsWith("/api/peers/eu/"))
          return new Response("down", { status: 502 });
        const rows =
          stored[
            url.pathname.startsWith("/api/peers/india/") ? "india" : "us"
          ]!;
        const offset = Number(url.searchParams.get("offset"));
        const limit = Math.min(Number(url.searchParams.get("limit")), 500);
        return Response.json({
          total: rows.length,
          traces: rows.slice(offset, offset + limit),
        });
      },
      (api) =>
        api.history(
          "traces",
          new URLSearchParams("from=0&to=99999&limit=100&offset=1100"),
        ),
    );
    // Rows 1100-1199 of the 1400 interleaved ones: u550, i550, u551, ...; past what one answer of each holds.
    expect(page.total).toBe(1400);
    expect(page.traces).toHaveLength(100);
    expect(page.traces[0]!.traceId).toBe("u550");
    expect(page.traces[99]!.traceId).toBe("i599");
  });

  it("asks only the chosen instance, and finds a stored request on the peer that has it", async () => {
    const asked: string[] = [];
    const respond = (url: URL) => {
      asked.push(url.pathname);
      if (url.pathname === "/api/state") return state();
      if (url.pathname === "/api/peers/india/api/history/traces/t1")
        return Response.json(trace("t1", 1));
      if (url.pathname.includes("/traces/"))
        return new Response("Not found", { status: 404 });
      return Response.json({
        total: 0,
        clientErrors: 0,
        serverErrors: 0,
        medianMs: 0,
        p95Ms: 0,
      });
    };
    await run(respond, (api) =>
      api.history("summary", new URLSearchParams("from=0&to=9&instance=india")),
    );
    expect(asked).toEqual([
      "/api/state",
      "/api/peers/india/api/history/summary",
    ]);
    const found = await run(respond, (api) => api.historyTrace("t1"));
    expect(found).toMatchObject({ traceId: "t1", instance: "india" });
  });
});

describe("the export address", () => {
  it("is the chosen peer's when one is chosen, and this instance's otherwise", () => {
    const params = (query: string) => new URLSearchParams(query);
    expect(exportUrl(params("from=1&instance=india"), ["india"])).toBe(
      "/api/peers/india/api/history/export?from=1&instance=india",
    );
    expect(exportUrl(params("from=1"), ["india"])).toBe(
      "/api/history/export?from=1",
    );
    expect(exportUrl(params("instance=us&instance=india"), ["india"])).toBe(
      "/api/history/export?instance=us&instance=india",
    );
    expect(exportUrl(params("instance=us"), ["india"])).toBe(
      "/api/history/export?instance=us",
    );
  });
});
