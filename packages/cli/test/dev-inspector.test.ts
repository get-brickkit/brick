import { afterEach, describe, expect, it } from "bun:test";
import * as Brick from "@brickkit/core";
import {
  INSPECTOR_READ_ONLY_HEADER,
  INSPECTOR_TOKEN_HEADER,
  ROUTES,
  workflowRunUrl,
  workflowRunsUrl,
} from "../src/dashboard-protocol";
import { startInspector } from "../src/dev-inspector";
import { effectApp } from "./helpers";

/** An app with the given events and no workflow engine, so no runs to show. */
const withoutRuns = (events: object) =>
  ({ workflowRuns: async () => undefined, events }) as never;

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** Start the inspector of `app` for one test, with its address and the token it asks for. */
async function inspect(app: Parameters<typeof startInspector>[0]) {
  const inspector = (await startInspector(app))!;
  stops.push(inspector.stop);
  return {
    base: `http://127.0.0.1:${inspector.port}`,
    headers: { [INSPECTOR_TOKEN_HEADER]: inspector.token },
    workflows: inspector.workflows,
  };
}

const run = {
  id: "abc",
  workflow: "Order",
  status: "completed",
  startedAt: 1_700_000_000_000,
};

describe("startInspector", () => {
  it("serves the runs of an app's engine, to the dashboard only, and changes none", async () => {
    const asked: object[] = [];
    const { base, headers, workflows } = await inspect(
      effectApp({
        list: async (options) => {
          asked.push(options);
          return { runs: [run], workflows: ["Order"], cursor: null };
        },
        get: async (id) =>
          id === "abc" ? { ...run, payload: {}, activities: [] } : undefined,
      }),
    );
    expect(workflows).toBe(true);

    expect((await fetch(`${base}${workflowRunsUrl({})}`)).status).toBe(403);
    const list = await fetch(
      `${base}${workflowRunsUrl({ workflow: "Order", status: "failed", cursor: "50", limit: 10 })}`,
      { headers },
    );
    expect(await list.json()).toEqual({
      runs: [run],
      workflows: ["Order"],
      cursor: null,
    });
    expect(asked).toEqual([
      { workflow: "Order", status: "failed", cursor: "50", limit: 10 },
    ]);

    const one = await fetch(`${base}${workflowRunUrl("abc")}`, { headers });
    expect(await one.json()).toMatchObject({ id: "abc", payload: {} });
    const missing = await fetch(`${base}${workflowRunUrl("nope")}`, {
      headers,
    });
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("nope");

    // Only reads: a change is not a route, even from a caller that may change things.
    for (const method of ["POST", "PUT", "DELETE"])
      expect(
        (
          await fetch(`${base}${workflowRunUrl("abc")}`, {
            method,
            headers,
          })
        ).status,
      ).toBe(404);
  });

  it("refuses a status or a limit it does not know, and an address it cannot read", async () => {
    const { base, headers } = await inspect(
      effectApp({
        list: async () => ({ runs: [], workflows: [], cursor: null }),
        get: async () => undefined,
      }),
    );
    const path = ROUTES.workflows.path;
    for (const bad of ["?status=stuck", "?limit=0", "?limit=ten"]) {
      const answer = await fetch(`${base}${path}/runs${bad}`, { headers });
      expect(answer.status).toBe(400);
    }
    expect((await fetch(`${base}${path}/runs/%E0`, { headers })).status).toBe(
      400,
    );
    expect((await fetch(`${base}${path}/other`, { headers })).status).toBe(404);
  });

  it("answers 500 with the reason when reading the engine fails", async () => {
    const { base, headers } = await inspect(
      effectApp({
        list: async () => {
          throw new Error("database is locked");
        },
        get: async () => undefined,
      }),
    );
    const answer = await fetch(`${base}${workflowRunsUrl({})}`, { headers });
    expect(answer.status).toBe(500);
    expect(await answer.text()).toBe("database is locked");
  });

  it("does nothing for an app that runs no workflows", async () => {
    const app = Brick.App({ services: [], docs: false });
    try {
      expect(await startInspector(app)).toBeUndefined();
    } finally {
      await app.stop();
    }
  });

  it("serves the app's schedules, without workflows: list them and run one", async () => {
    const triggered: string[] = [];
    const schedules = {
      list: async () => [{ name: "backup" }],
      trigger: async (name: string) => {
        if (name !== "backup") throw new Error(`No schedule named '${name}'`);
        triggered.push(name);
        return true;
      },
    };
    const { base, headers, workflows } = await inspect(
      withoutRuns({
        schedules,
        describe: () => ({ schedules: [{ name: "backup" }] }),
      }),
    );
    expect(workflows).toBe(false);
    const runs = await fetch(`${base}${workflowRunsUrl({})}`, { headers });
    expect(runs.status).toBe(404);
    const url = `${base}${ROUTES.schedules.path}`;
    expect((await fetch(url)).status).toBe(403);
    expect(await (await fetch(url, { headers })).json()).toEqual([
      { name: "backup" },
    ]);
    const run = await fetch(`${url}/backup`, { method: "POST", headers });
    expect(await run.json()).toEqual({ started: true });
    expect(triggered).toEqual(["backup"]);
    const missing = await fetch(`${url}/nope`, { method: "POST", headers });
    expect(missing.status).toBe(404);
    const malformed = await fetch(`${url}/%E0`, { method: "POST", headers });
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).toContain("URI");
  });

  it("lets a caller the dashboard marks read-only look at runs, and change no schedule", async () => {
    const triggered: string[] = [];
    const { base, headers: signedIn } = await inspect(
      effectApp(
        {
          list: async () => ({ runs: [], workflows: [], cursor: null }),
          get: async () => undefined,
        },
        {
          schedules: {
            list: async () => [{ name: "backup" }],
            trigger: async (name: string) => triggered.push(name) > 0,
          },
          describe: () => ({ schedules: [{ name: "backup" }] }),
        },
      ),
    );
    const headers = { ...signedIn, [INSPECTOR_READ_ONLY_HEADER]: "1" };

    expect(
      (await fetch(`${base}${workflowRunsUrl({})}`, { headers })).status,
    ).toBe(200);
    const list = await fetch(`${base}${ROUTES.schedules.path}`, { headers });
    expect(await list.json()).toEqual([{ name: "backup" }]);

    const run = await fetch(`${base}${ROUTES.schedules.path}/backup`, {
      method: "POST",
      headers,
    });
    expect(run.status).toBe(403);
    expect(await run.text()).toContain("sign in as a user");
    expect(triggered).toEqual([]);
    const missing = await fetch(`${base}${ROUTES.schedules.path}/nope`, {
      method: "POST",
      headers,
    });
    expect(missing.status).toBe(404);
  });

  // No read-only header: the dashboard let in someone who may change things.
  it("refuses to run a schedule, even for a signed-in user, in a process that does not dispatch", async () => {
    const triggered: string[] = [];
    const { base, headers } = await inspect(
      withoutRuns({
        schedules: {
          list: async () => [{ name: "backup" }],
          trigger: async (name: string) => triggered.push(name) > 0,
        },
        describe: () => ({ dispatch: false, schedules: [{ name: "backup" }] }),
      }),
    );

    const list = await fetch(`${base}${ROUTES.schedules.path}`, { headers });
    expect(await list.json()).toEqual([{ name: "backup" }]);

    const run = await fetch(`${base}${ROUTES.schedules.path}/backup`, {
      method: "POST",
      headers,
    });
    expect(run.status).toBe(403);
    expect(await run.text()).toContain("another process runs");
    expect(triggered).toEqual([]);
  });

  it("answers 500, not 404, when running a schedule fails for another reason", async () => {
    const { base, headers } = await inspect(
      withoutRuns({
        describe: () => ({ schedules: [{ name: "backup" }] }),
        schedules: {
          list: async () => [],
          trigger: async () => {
            throw new Error("connection refused");
          },
        },
      }),
    );
    const response = await fetch(`${base}${ROUTES.schedules.path}/backup`, {
      method: "POST",
      headers,
    });
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("connection refused");
  });
});
