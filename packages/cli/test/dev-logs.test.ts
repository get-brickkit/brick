import { afterEach, describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { DashboardSnapshot } from "../src/dashboard-protocol";
import {
  CLI,
  capture,
  freePort,
  ownFixture,
  waitFor,
  waitForOutput,
} from "./helpers";

// What `brick dev` with its dashboard shows of an app's log lines: the
// terminal prints every one, and the Logs view lists those of schedules and
// listeners next to those of requests.
const children: ReturnType<typeof Bun.spawn>[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill();
    await child.exited;
  }
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

async function dev() {
  const fixture = await ownFixture("dev-logs-app.ts");
  folders.push(dirname(fixture));
  const port = freePort();
  const dashboardPort = freePort();
  const child = Bun.spawn(
    [
      process.execPath,
      CLI,
      "dev",
      fixture,
      "--port",
      String(port),
      "--dashboard-port",
      String(dashboardPort),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  children.push(child);
  const { read } = capture(child);
  await waitForOutput(read, "API Gateway running", 20_000);
  const post = (path: string, body: object) =>
    fetch(`http://localhost:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const state = async () =>
    (await (
      await fetch(`http://127.0.0.1:${dashboardPort}/api/state`)
    ).json()) as DashboardSnapshot;
  const logLines = async () => {
    const { traces, jobs } = await state();
    return [...traces, ...jobs].flatMap((trace) =>
      trace.spans.flatMap((span) =>
        span.events
          .filter((event) => event.name === "log")
          .map((event) => ({
            trace: trace.name,
            message: String(event.attributes["log.message"]),
          })),
      ),
    );
  };
  return { read, post, state, logLines };
}

describe("log lines under brick dev with the dashboard", () => {
  it("prints the lines of schedules and listeners, and the Logs view lists them", async () => {
    const { read, post, logLines } = await dev();
    expect((await post("/api/notes/create", { title: "hi" })).status).toBe(200);
    await waitForOutput(read, "[INFO] schedule line");
    await waitForOutput(read, "[INFO] listener line hi");
    await waitForOutput(read, "[INFO] request line hi");
    const unsplit = async () =>
      (await logLines()).filter(
        (line) => !line.trace.startsWith("listener split"),
      );
    await waitFor(async () => (await unsplit()).length >= 6);
    // Each line once: the console capture does not record Brick's own print again.
    const byMessage = (a: { message: string }, b: { message: string }) =>
      a.message.localeCompare(b.message);
    expect((await unsplit()).sort(byMessage)).toEqual([
      { trace: "listener gen", message: "gen line" },
      { trace: "listener log-created", message: "listener line hi" },
      { trace: "schedule purge", message: "purge done" },
      { trace: "schedule purge", message: "purge start" },
      { trace: "POST /api/notes/create", message: "request line hi" },
      { trace: "schedule tick", message: "schedule line" },
    ]);
    expect(read().split("[INFO] request line hi")).toHaveLength(2);
  }, 60_000);

  it("keeps a job's lines in one trace when a child span ends before its first await", async () => {
    const { read, post, state, logLines } = await dev();
    expect((await post("/api/notes/create", { title: "hi" })).status).toBe(200);
    await waitForOutput(read, "[INFO] split root 2");
    await waitFor(async () =>
      (await logLines()).some((line) => line.message === "split root 2"),
    );
    const split = (await logLines()).filter((line) =>
      line.message.startsWith("split"),
    );
    expect(split.map((line) => line.trace)).toEqual([
      "listener split",
      "listener split",
      "listener split",
    ]);
    const { traces, jobs } = await state();
    const all = [...traces, ...jobs];
    expect(all.filter((trace) => trace.name === "listener split")).toEqual([
      expect.objectContaining({ status: "ok" }),
    ]);
    expect(all.some((trace) => trace.status === "running")).toBe(false);
  }, 60_000);

  it("keeps the request traces while 120 requests' listeners run", async () => {
    const { read, post, state } = await dev();
    const titles = Array.from({ length: 120 }, (_, i) => `n${i}`);
    for (const title of titles)
      expect((await post("/api/notes/create", { title })).status).toBe(200);
    await waitFor(
      () => read().split("[INFO] split root 2").length === titles.length + 1,
      15_000,
      "every split delivery",
    );
    // Records arrive in order: once this request is listed, every delivery's are in.
    expect((await post("/api/notes/fail", {})).status).toBe(200);
    await waitFor(async () =>
      (await state()).traces.some(
        (trace) => trace.name === "POST /api/notes/fail",
      ),
    );
    const requests = (await state()).traces.filter(
      (trace) => trace.name === "POST /api/notes/create",
    );
    expect(requests).toHaveLength(titles.length);
  }, 60_000);

  it("prints a failed delivery's cause, records each attempt, and leaves request ids off its lines", async () => {
    const { read, post, state } = await dev();
    expect((await post("/api/notes/fail", {})).status).toBe(200);
    await waitForOutput(read, "[ERROR] [Brick] Listener 'silent' failed");
    await waitForOutput(
      read,
      "[ERROR] [Brick] Listener 'flaky' failed (attempt 2)",
    );
    const output = read();
    expect(output.split("Error: silent boom")).toHaveLength(2);
    // A delivery is not the request that emitted the event.
    const flakyLine = output
      .split("\n")
      .find((line) => line.includes("flaky try 1"));
    expect(flakyLine?.trimEnd().endsWith("[INFO] flaky try 1")).toBe(true);
    const root = async (name: string) =>
      (await state()).jobs
        .filter((job) => job.name === name)
        .map((job) => job.spans.find((span) => !span.parentSpanId)!);
    await waitFor(
      async () =>
        (await root("listener flaky")).length === 2 &&
        (await root("listener silent")).length === 1,
    );
    expect(
      (await root("listener flaky"))
        .map((span) => span.attributes["brick.listener.attempt"])
        .sort(),
    ).toEqual([1, 2]);
    expect(await root("listener silent")).toEqual([
      expect.objectContaining({
        status: "error",
        attributes: expect.objectContaining({
          "brick.listener": "silent",
          "brick.listener.event": "notes.failing",
          "brick.listener.attempt": 1,
        }),
      }),
    ]);
  }, 60_000);

  it("prints the cause of a 500 above its request line", async () => {
    const { read, post } = await dev();
    expect((await post("/api/notes/explode", {})).status).toBe(500);
    await waitForOutput(read, "POST /api/notes/explode → 500");
    const output = read();
    const cause = output.indexOf("Error: db down");
    expect(cause).toBeGreaterThan(-1);
    expect(cause).toBeLessThan(output.indexOf("POST /api/notes/explode → 500"));
    expect(output.split("Error: db down")).toHaveLength(2);
  }, 60_000);
});
