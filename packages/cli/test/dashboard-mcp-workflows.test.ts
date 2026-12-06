import { afterEach, describe, expect, it } from "bun:test";
import { MAX_RUN_CHARS } from "../src/dashboard-mcp-workflows";
import { startDevDashboard } from "../src/dev-dashboard";
import { startInspector, type Inspector } from "../src/dev-inspector";
import { DevTelemetryStore } from "../src/dev-telemetry-store";
import { effectApp } from "./helpers";

const token = "0123456789abcdef-secret";

const rpc = (method: string, params?: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });

const NOW = Date.now();

const summary = (index: number, extra: Record<string, unknown> = {}) => ({
  id: `wrun_${index}`,
  workflow: index % 2 ? "shipOrder" : "shipParcel",
  status: "completed",
  startedAt: NOW - index * 60_000,
  completedAt: NOW - index * 60_000 + 800,
  ...extra,
});

/** The engine's reader, with the runs it holds and the reads it served. */
function stubRuns() {
  const runs = {
    reads: [] as object[],
    all: Array.from({ length: 6 }, (_, index) => {
      const failed = index === 2 || index === 3;
      return summary(index + 1, {
        status: failed ? "failed" : "completed",
        ...(failed
          ? { error: { name: "Error", message: `step ${index} blew up` } }
          : {}),
      });
    }) as Record<string, unknown>[],
    detail: {
      ...summary(1, { status: "failed" }),
      payload: { orderId: "o-1", card: "4242" },
      error: {
        name: "Error",
        message: "carrier timeout",
        stack: "Error: carrier timeout",
      },
      activities: [
        {
          name: "charge",
          attempt: 1,
          status: "failed",
          error: { name: "Error", message: "card declined" },
          startedAt: NOW - 59_000,
          completedAt: NOW - 58_000,
        },
        {
          name: "charge",
          attempt: 2,
          status: "completed",
          result: { charged: true },
          startedAt: NOW - 58_000,
          completedAt: NOW - 57_000,
        },
      ],
      deferreds: [
        { name: "approval", status: "completed", result: "approved" },
      ],
      clocks: [{ name: "cooldown", wakeAt: NOW + 600_000 }],
    } as Record<string, unknown>,
    list: async (options: {
      status?: string;
      workflow?: string;
      cursor?: string;
      limit?: number;
    }) => {
      runs.reads.push(options);
      const matching = runs.all.filter(
        (item) =>
          (!options.status || item.status === options.status) &&
          (!options.workflow || item.workflow === options.workflow),
      );
      const start = Number(options.cursor ?? 0);
      const end = start + (options.limit ?? 50);
      return {
        runs: matching.slice(start, end),
        workflows: ["shipOrder", "shipParcel"],
        cursor: end < matching.length ? String(end) : null,
      };
    },
    get: async (id: string) => (id === "wrun_1" ? runs.detail : undefined),
  };
  return runs;
}

const schedule = {
  name: "nightly",
  kind: "handler",
  every: 86_400_000,
  enabled: true,
  nextRunAt: "2026-11-20T00:00:00.000Z",
  running: false,
  attempts: 0,
  lastSuccessAt: "2026-11-19T00:00:00.000Z",
  runs: Array.from({ length: 7 }, (_, index) => ({
    slot: `2026-11-1${index}T00:00:00.000Z`,
    trigger: "schedule",
    attempt: 1,
    startedAt: "2026-11-19T00:00:00.000Z",
    finishedAt: "2026-11-19T00:00:01.000Z",
    outcome: index === 1 ? "failed" : "succeeded",
    ...(index === 1 ? { error: "connection refused" } : {}),
  })),
};

const open: { stop(): void }[] = [];
afterEach(() => {
  for (const item of open.splice(0)) item.stop();
});

async function setup(
  options: {
    runs?: ReturnType<typeof stubRuns>;
    workflows?: boolean;
    schedules?: boolean;
    inspector?: boolean;
    mode?: "dev" | "production";
  } = {},
) {
  const runs = options.runs ?? stubRuns();
  const triggered: string[] = [];
  const events = {
    ...(options.schedules === false
      ? {}
      : {
          schedules: {
            list: async () => [schedule],
            trigger: async (name: string) => triggered.push(name) > 0,
          },
        }),
    describe: () => ({ schedules: [{ name: "nightly" }] }),
  };
  // An app without workflows has no runs to show.
  const app = effectApp(runs, events);
  const inspector = (await startInspector(
    options.workflows === false
      ? ({ ...(app as object), workflowRuns: async () => undefined } as never)
      : app,
  )) as Inspector;
  const store = new DevTelemetryStore();
  if (options.inspector !== false)
    store.setInspector({
      port: inspector.port,
      token: inspector.token,
      workflows: inspector.workflows,
    });
  store.setArchitecture(
    {
      version: "1",
      services: [],
      events: {
        listeners: [],
        dispatch: false,
        recorders: [],
        ...(options.schedules === false
          ? {}
          : {
              schedules: [{ name: "nightly", kind: "handler", enabled: true }],
            }),
      },
    },
    1,
  );
  const production = options.mode === "production";
  const dashboard = await startDevDashboard({
    port: 0,
    store,
    ...(production
      ? {
          mode: "production" as const,
          mcp: true,
          inspector: options.inspector,
          auth: { token },
        }
      : {}),
  });
  open.push({
    stop() {
      dashboard.stop();
      inspector.stop();
    },
  });
  const base = `http://127.0.0.1:${dashboard.port}`;
  const headers = production ? { authorization: `Bearer ${token}` } : {};
  const post = (body: string) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  return {
    runs,
    triggered,
    inspector,
    async names() {
      const { result } = await (await post(rpc("tools/list"))).json();
      return result.tools.map(
        (tool: { name: string }) => tool.name,
      ) as string[];
    },
    async call(name: string, args: Record<string, unknown> = {}) {
      const { result, error } = await (
        await post(rpc("tools/call", { name, arguments: args }))
      ).json();
      if (error) return { rpcError: error };
      const body: string = result.content[0].text;
      return result.isError
        ? { isError: true as const, text: body }
        : { isError: false as const, text: body, data: JSON.parse(body) };
    },
  };
}

const WORKFLOW_TOOLS = ["list_schedules", "list_runs", "get_run"];
const has = (names: string[]) =>
  WORKFLOW_TOOLS.filter((name) => names.includes(name));

describe("the workflow and schedule tools", () => {
  it("are listed when the dashboard serves the runs, and left out when it does not", async () => {
    const both = await setup();
    expect(has(await both.names())).toEqual(WORKFLOW_TOOLS);

    // Schedules only, as for an app without workflows: no runs to list.
    const schedulesOnly = await setup({ workflows: false });
    expect(has(await schedulesOnly.names())).toEqual(["list_schedules"]);

    // Workflows only: no schedules to list.
    const workflowsOnly = await setup({ schedules: false });
    expect(has(await workflowsOnly.names())).toEqual(["list_runs", "get_run"]);

    // Nothing served at all.
    const none = await setup({ inspector: false });
    expect(has(await none.names())).toEqual([]);
    expect(await none.call("list_runs")).toMatchObject({ rpcError: {} });
  });

  it("are left out in production unless the app turned the inspector on", async () => {
    const off = await setup({ mode: "production" });
    expect(has(await off.names())).toEqual([]);
    const on = await setup({ mode: "production", inspector: true });
    expect(has(await on.names())).toEqual(WORKFLOW_TOOLS);
  });

  it("list the schedules with their last runs", async () => {
    const { call, triggered } = await setup();
    const { data } = (await call("list_schedules")) as any;
    expect(data.schedules).toHaveLength(1);
    expect(data.schedules[0]).toMatchObject({
      name: "nightly",
      kind: "handler",
      schedule: "every 1d",
      enabled: true,
      running: false,
      nextRunAt: "2026-11-20T00:00:00.000Z",
      lastSuccessAt: "2026-11-19T00:00:00.000Z",
    });
    expect(data.schedules[0].lastRuns).toHaveLength(5);
    expect(data.schedules[0].lastRuns[1]).toMatchObject({
      outcome: "failed",
      error: "connection refused",
    });
    expect(triggered).toEqual([]);
  });

  it("list runs by status, workflow and window", async () => {
    const { call } = await setup();
    const all = (await call("list_runs")) as any;
    expect(all.data.runs).toHaveLength(6);
    expect(all.data.runs[0]).toMatchObject({
      runId: "wrun_1",
      workflow: "shipOrder",
      status: "completed",
      durationMs: 800,
      startedAt: new Date(NOW - 60_000).toISOString(),
    });

    const failed = (await call("list_runs", { status: "failed" })) as any;
    expect(failed.data.runs.map((item: any) => item.runId)).toEqual([
      "wrun_3",
      "wrun_4",
    ]);
    expect(failed.data.runs[0].error).toBe("step 2 blew up");

    const named = (await call("list_runs", { workflow: "shipParcel" })) as any;
    expect(named.data.runs.map((item: any) => item.runId)).toEqual([
      "wrun_2",
      "wrun_4",
      "wrun_6",
    ]);
    const recent = (await call("list_runs", { from: "150s" })) as any;
    expect(recent.data.runs.map((item: any) => item.runId)).toEqual([
      "wrun_1",
      "wrun_2",
    ]);
    const limited = (await call("list_runs", { limit: 2 })) as any;
    expect(limited.data.runs).toHaveLength(2);
    expect(limited.data.hasMore).toBe(true);
    expect(await call("list_runs", { status: "stuck" })).toMatchObject({
      isError: true,
    });
    expect(await call("list_runs", { from: "1m", to: "2h" })).toMatchObject({
      isError: true,
    });
  });

  it("show one run with its activities, deferreds and clocks", async () => {
    const { call } = await setup();
    const { data } = (await call("get_run", { run_id: "wrun_1" })) as any;
    expect(data).toMatchObject({
      runId: "wrun_1",
      workflow: "shipOrder",
      status: "failed",
      payload: { orderId: "o-1", card: "4242" },
      error: { name: "Error", message: "carrier timeout" },
    });
    expect(data.activities).toHaveLength(2);
    expect(data.activities[0]).toMatchObject({
      name: "charge",
      attempt: 1,
      status: "failed",
      durationMs: 1000,
      error: { message: "card declined" },
    });
    expect(data.activities[1]).toMatchObject({
      attempt: 2,
      status: "completed",
      result: { charged: true },
    });
    expect(data.deferreds).toEqual([
      { name: "approval", status: "completed", result: "approved" },
    ]);
    expect(data.clocks).toEqual([
      { name: "cooldown", wakeAt: new Date(NOW + 600_000).toISOString() },
    ]);
    expect(await call("get_run")).toMatchObject({ isError: true });
    // The server's reason, not a bare status.
    const missing = (await call("get_run", { run_id: "nope" })) as any;
    expect(missing).toMatchObject({ isError: true });
    expect(missing.text).toContain("No workflow run 'nope'");
  });

  it("say when a run list stopped before it had looked through every run", async () => {
    const runs = stubRuns();
    runs.all = Array.from({ length: 1500 }, (_, index) => summary(index + 1));
    const { call } = await setup({ runs });
    // Nothing matches the window's limit of pages, and there are always more runs to read.
    const none = (await call("list_runs", { to: "1d", limit: 5 })) as any;
    expect(none.data.runs).toEqual([]);
    expect(none.data.truncated).toBe(true);
    expect(none.data.note).toContain("newest 1000 runs");
    // Enough found: that is a full page, not a cut-short search.
    const full = (await call("list_runs", { limit: 5 })) as any;
    expect(full.data.hasMore).toBe(true);
    expect(full.data.truncated).toBeUndefined();
  });

  it("cut a run's long values and many attempts to the cap, and say so", async () => {
    const runs = stubRuns();
    runs.detail = {
      ...runs.detail,
      payload: "x".repeat(200_000),
      activities: Array.from({ length: 400 }, (_, index) => ({
        name: `work${index}`,
        attempt: 1,
        status: "completed",
        result: "z".repeat(3000),
        startedAt: NOW - 50_000 + index,
        completedAt: NOW - 50_000 + index + 1,
      })),
    };
    const { call } = await setup({ runs });
    const answer = (await call("get_run", { run_id: "wrun_1" })) as any;
    expect(answer.text.length).toBeLessThanOrEqual(MAX_RUN_CHARS);
    expect(answer.data.note).toContain("Cut to fit");
    expect(answer.data.note).toContain("activity attempts are left out");
    expect(answer.data.payload.chars).toBe(200_002);
    expect(answer.data.activities.length).toBeLessThan(400);
  });

  it("only read: every read of the engine is a list or a get", async () => {
    const { call, runs, triggered } = await setup();
    for (const name of WORKFLOW_TOOLS)
      await call(name, { run_id: "wrun_1", status: "failed" });
    expect(runs.reads.length).toBeGreaterThan(0);
    expect(triggered).toEqual([]);
  });
});
