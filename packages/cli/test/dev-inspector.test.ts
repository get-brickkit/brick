import { describe, expect, it } from "bun:test";
import { brick } from "@brickkit/core";
import {
  INSPECTOR_READ_ONLY_HEADER,
  INSPECTOR_TOKEN_HEADER,
  ROUTES,
  workflowRunUrl,
  workflowRunsUrl,
} from "../src/dashboard-protocol";
import { startInspector } from "../src/dev-inspector";
import { effectApp } from "./helpers";

const run = {
  id: "abc",
  workflow: "Order",
  status: "completed",
  startedAt: 1_700_000_000_000,
};

describe("startInspector", () => {
  it("serves the runs of an Effect app's engine, to the dashboard only, and changes none", async () => {
    const asked: object[] = [];
    const inspector = await startInspector(
      effectApp({
        list: async (options) => {
          asked.push(options);
          return { runs: [run], workflows: ["Order"], cursor: null };
        },
        get: async (id) =>
          id === "abc" ? { ...run, payload: {}, activities: [] } : undefined,
      }),
    );
    try {
      expect(inspector?.workflows).toBe(true);
      const base = `http://127.0.0.1:${inspector!.port}`;
      const headers = { [INSPECTOR_TOKEN_HEADER]: inspector!.token };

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
    } finally {
      inspector?.stop();
    }
  });

  it("refuses a status or a limit it does not know, and an address it cannot read", async () => {
    const inspector = await startInspector(
      effectApp({
        list: async () => ({ runs: [], workflows: [], cursor: null }),
        get: async () => undefined,
      }),
    );
    try {
      const base = `http://127.0.0.1:${inspector!.port}`;
      const headers = { [INSPECTOR_TOKEN_HEADER]: inspector!.token };
      const path = ROUTES.workflows.path;
      for (const bad of ["?status=stuck", "?limit=0", "?limit=ten"]) {
        const answer = await fetch(`${base}${path}/runs${bad}`, { headers });
        expect(answer.status).toBe(400);
      }
      expect((await fetch(`${base}${path}/runs/%E0`, { headers })).status).toBe(
        400,
      );
      expect((await fetch(`${base}${path}/other`, { headers })).status).toBe(
        404,
      );
    } finally {
      inspector?.stop();
    }
  });

  it("answers 500 with the reason when reading the engine fails", async () => {
    const inspector = await startInspector(
      effectApp({
        list: async () => {
          throw new Error("database is locked");
        },
        get: async () => undefined,
      }),
    );
    try {
      const answer = await fetch(
        `http://127.0.0.1:${inspector!.port}${workflowRunsUrl({})}`,
        { headers: { [INSPECTOR_TOKEN_HEADER]: inspector!.token } },
      );
      expect(answer.status).toBe(500);
      expect(await answer.text()).toBe("database is locked");
    } finally {
      inspector?.stop();
    }
  });

  it("does nothing for an app that runs no workflows", async () => {
    expect(
      await startInspector(brick({ services: [], docs: false })),
    ).toBeUndefined();
  });

  it("shows no runs for a classic app, though it runs workflows", async () => {
    // Its world is not read: classic apps have no Workflows view.
    expect(
      await startInspector({
        events: { workflows: { world: {} }, describe: () => ({}) },
      } as never),
    ).toBeUndefined();
    const inspector = await startInspector({
      events: {
        workflows: { world: {} },
        schedules: { list: async () => [{ name: "backup" }] },
        describe: () => ({ schedules: [{ name: "backup" }] }),
      },
    } as never);
    try {
      expect(inspector!.workflows).toBe(false);
      const base = `http://127.0.0.1:${inspector!.port}`;
      const headers = { [INSPECTOR_TOKEN_HEADER]: inspector!.token };
      expect(
        (await fetch(`${base}${workflowRunsUrl({})}`, { headers })).status,
      ).toBe(404);
    } finally {
      inspector?.stop();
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
    const inspector = await startInspector({
      events: {
        schedules,
        describe: () => ({ schedules: [{ name: "backup" }] }),
      },
    } as never);
    try {
      expect(inspector!.workflows).toBe(false);
      const base = `http://127.0.0.1:${inspector!.port}${ROUTES.schedules.path}`;
      const headers = { [INSPECTOR_TOKEN_HEADER]: inspector!.token };
      expect((await fetch(base)).status).toBe(403);
      expect(await (await fetch(base, { headers })).json()).toEqual([
        { name: "backup" },
      ]);
      const run = await fetch(`${base}/backup`, { method: "POST", headers });
      expect(await run.json()).toEqual({ started: true });
      expect(triggered).toEqual(["backup"]);
      const missing = await fetch(`${base}/nope`, { method: "POST", headers });
      expect(missing.status).toBe(404);
      const malformed = await fetch(`${base}/%E0`, { method: "POST", headers });
      expect(malformed.status).toBe(400);
      expect(await malformed.text()).toContain("URI");
    } finally {
      inspector?.stop();
    }
  });

  it("lets a caller the dashboard marks read-only look at runs, and change no schedule", async () => {
    const triggered: string[] = [];
    const inspector = await startInspector(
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
    try {
      const base = `http://127.0.0.1:${inspector!.port}`;
      const headers = {
        [INSPECTOR_TOKEN_HEADER]: inspector!.token,
        [INSPECTOR_READ_ONLY_HEADER]: "1",
      };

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
    } finally {
      inspector?.stop();
    }
  });

  it("refuses to run a schedule, even for a signed-in user, in a process that does not dispatch", async () => {
    const triggered: string[] = [];
    const inspector = await startInspector({
      events: {
        schedules: {
          list: async () => [{ name: "backup" }],
          trigger: async (name: string) => triggered.push(name) > 0,
        },
        describe: () => ({ dispatch: false, schedules: [{ name: "backup" }] }),
      },
    } as never);
    try {
      const base = `http://127.0.0.1:${inspector!.port}`;
      // No read-only header: the dashboard let in someone who may change things.
      const headers = { [INSPECTOR_TOKEN_HEADER]: inspector!.token };

      const list = await fetch(`${base}${ROUTES.schedules.path}`, { headers });
      expect(await list.json()).toEqual([{ name: "backup" }]);

      const run = await fetch(`${base}${ROUTES.schedules.path}/backup`, {
        method: "POST",
        headers,
      });
      expect(run.status).toBe(403);
      expect(await run.text()).toContain("another process runs");
      expect(triggered).toEqual([]);
    } finally {
      inspector?.stop();
    }
  });

  it("answers 500, not 404, when running a schedule fails for another reason", async () => {
    const inspector = await startInspector({
      events: {
        describe: () => ({ schedules: [{ name: "backup" }] }),
        schedules: {
          list: async () => [],
          trigger: async () => {
            throw new Error("connection refused");
          },
        },
      },
    } as never);
    try {
      const response = await fetch(
        `http://127.0.0.1:${inspector!.port}${ROUTES.schedules.path}/backup`,
        {
          method: "POST",
          headers: { [INSPECTOR_TOKEN_HEADER]: inspector!.token },
        },
      );
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("connection refused");
    } finally {
      inspector?.stop();
    }
  });
});
