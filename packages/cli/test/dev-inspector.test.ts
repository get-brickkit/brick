import { describe, expect, it, spyOn } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { brick } from "@brickkit/core";
import {
  INSPECTOR_READ_ONLY_HEADER,
  INSPECTOR_TOKEN_HEADER,
  ROUTES,
} from "../src/dashboard-protocol";
import { startInspector } from "../src/dev-inspector";

const built = join(import.meta.dir, "..", "inspector-dist");

describe("startInspector", () => {
  it("serves the inspector for the app's own world, to the dashboard only", async () => {
    // All the inspector reads of an app is its world.
    const world = {
      listed: 0,
      runs: {
        list: async () => {
          world.listed++;
          return { data: [], cursor: null, hasMore: false };
        },
      },
    };
    const app = { events: { workflows: { world }, describe: () => ({}) } };
    const inspector = await startInspector(app as never);
    try {
      expect(inspector).toBeDefined();
      const base = `http://127.0.0.1:${inspector!.port}`;
      const headers = { [INSPECTOR_TOKEN_HEADER]: inspector!.token };

      expect((await fetch(`${base}/workflows/`)).status).toBe(403);
      expect((await fetch(`${base}/workflows/`, { headers })).status).toBe(200);

      // The handler is given the app's own world.
      const rpc = await fetch(`${base}/workflows/api/rpc`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ method: "fetchRuns", params: {} }),
      });
      expect(rpc.status).toBe(200);
      expect(world.listed).toBe(1);
    } finally {
      inspector?.stop();
    }
  });

  it("serves the page's scripts and styles from the build, to keep", async () => {
    const inspector = await startInspector({
      events: { workflows: { world: {} }, describe: () => ({}) },
    } as never);
    try {
      const base = `http://127.0.0.1:${inspector!.port}`;
      const headers = { [INSPECTOR_TOKEN_HEADER]: inspector!.token };
      const styles = readdirSync(join(built, "client", "assets")).find((name) =>
        name.endsWith(".css"),
      )!;

      const asset = await fetch(`${base}/workflows/assets/${styles}`, {
        headers,
      });
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toContain("text/css");
      expect(asset.headers.get("cache-control")).toContain("immutable");

      // Nothing else under assets/ is a file: a name the build lacks, a folder,
      // a path through a file, a name no file system takes. A plain 404, not the
      // page (which answers HTML) and not a server error.
      for (const path of [
        "assets/missing.js",
        "assets/",
        `assets/${styles}/x`,
        `assets/${"a".repeat(300)}`,
      ]) {
        const other = await fetch(`${base}/workflows/${path}`, { headers });
        expect(other.status).toBe(404);
        expect(await other.text()).toBe("Not found");
        expect(other.headers.get("cache-control") ?? "").not.toContain(
          "immutable",
        );
      }
    } finally {
      inspector?.stop();
    }
  });

  it("does nothing for an app that runs no workflows", async () => {
    expect(
      await startInspector(brick({ services: [], docs: false })),
    ).toBeUndefined();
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
      expect(
        (
          await fetch(`http://127.0.0.1:${inspector!.port}/workflows/`, {
            headers,
          })
        ).status,
      ).toBe(404);
    } finally {
      inspector?.stop();
    }
  });

  it("lets a caller the dashboard marks read-only look, and change nothing", async () => {
    const triggered: string[] = [];
    const inspector = await startInspector({
      events: {
        workflows: {
          world: {
            runs: {
              list: async () => ({ data: [], cursor: null, hasMore: false }),
            },
          },
        },
        schedules: {
          list: async () => [{ name: "backup" }],
          trigger: async (name: string) => triggered.push(name) > 0,
        },
        describe: () => ({ schedules: [{ name: "backup" }] }),
      },
    } as never);
    try {
      const base = `http://127.0.0.1:${inspector!.port}`;
      const headers = {
        [INSPECTOR_TOKEN_HEADER]: inspector!.token,
        [INSPECTOR_READ_ONLY_HEADER]: "1",
      };
      const rpc = (method: string) =>
        fetch(`${base}/workflows/api/rpc`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ method, params: {} }),
        });

      const list = await fetch(`${base}${ROUTES.schedules.path}`, { headers });
      expect(await list.json()).toEqual([{ name: "backup" }]);
      expect((await fetch(`${base}/workflows/`, { headers })).status).toBe(200);
      expect((await rpc("fetchRuns")).status).toBe(200);

      const run = await fetch(`${base}${ROUTES.schedules.path}/backup`, {
        method: "POST",
        headers,
      });
      expect(run.status).toBe(403);
      expect(await run.text()).toContain("sign in as a user");
      expect(triggered).toEqual([]);
      expect((await rpc("cancelRun")).status).toBe(403);
      const missing = await fetch(`${base}${ROUTES.schedules.path}/nope`, {
        method: "POST",
        headers,
      });
      expect(missing.status).toBe(404);
    } finally {
      inspector?.stop();
    }
  });

  it("refuses every change, even from a signed-in user, in a process that does not dispatch", async () => {
    const triggered: string[] = [];
    const inspector = await startInspector({
      events: {
        workflows: {
          world: {
            runs: {
              list: async () => ({ data: [], cursor: null, hasMore: false }),
            },
          },
        },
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
      const rpc = (method: string) =>
        fetch(`${base}/workflows/api/rpc`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ method, params: {} }),
        });

      const list = await fetch(`${base}${ROUTES.schedules.path}`, { headers });
      expect(await list.json()).toEqual([{ name: "backup" }]);
      expect((await rpc("fetchRuns")).status).toBe(200);

      const run = await fetch(`${base}${ROUTES.schedules.path}/backup`, {
        method: "POST",
        headers,
      });
      expect(run.status).toBe(403);
      expect(await run.text()).toContain("another process runs");
      expect(triggered).toEqual([]);
      for (const method of ["cancelRun", "recreateRun", "resumeHook"])
        expect((await rpc(method)).status).toBe(403);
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

  it("still serves the schedules when the inspector build is missing", async () => {
    const app = {
      events: {
        workflows: { world: {} },
        schedules: { list: async () => [{ name: "backup" }] },
        describe: () => ({ schedules: [{ name: "backup" }] }),
      },
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const inspector = await startInspector(
      app as never,
      join(built, "nowhere"),
    );
    try {
      expect(inspector!.workflows).toBe(false);
      expect(warn.mock.calls[0]![0]).toContain("not built");
      const response = await fetch(
        `http://127.0.0.1:${inspector!.port}${ROUTES.schedules.path}`,
        { headers: { [INSPECTOR_TOKEN_HEADER]: inspector!.token } },
      );
      expect(await response.json()).toEqual([{ name: "backup" }]);
    } finally {
      inspector?.stop();
      warn.mockRestore();
    }
  });

  it("says how to build it when the build is missing", async () => {
    const app = { events: { workflows: { world: {} } } };
    await expect(
      startInspector(app as never, join(built, "nowhere")),
    ).rejects.toThrow("not built");
  });
});
