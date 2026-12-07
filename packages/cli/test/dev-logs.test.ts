import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { DashboardSnapshot } from "../src/dashboard-protocol";
import { CLI, capture, freePort, waitFor, waitForOutput } from "./helpers";

// What `brick dev` with its dashboard shows of an app's log lines: the
// terminal prints every one, and the Logs view lists those of schedules and
// listeners next to those of requests.
const fixture = join(import.meta.dir, "fixtures/dev-logs-app.ts");

const children: ReturnType<typeof Bun.spawn>[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill();
    await child.exited;
  }
});

async function dev() {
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
  const logLines = async () => {
    const state = (await (
      await fetch(`http://127.0.0.1:${dashboardPort}/api/state`)
    ).json()) as DashboardSnapshot;
    return [...state.traces, ...state.jobs].flatMap((trace) =>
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
  return { read, post, logLines };
}

describe("log lines under brick dev with the dashboard", () => {
  it("prints the lines of schedules and listeners, and the Logs view lists them", async () => {
    const { read, post, logLines } = await dev();
    expect((await post("/api/notes/create", { title: "hi" })).status).toBe(200);
    await waitForOutput(read, "[INFO] schedule line");
    await waitForOutput(read, "[INFO] listener line hi");
    await waitForOutput(read, "[INFO] request line hi");
    await waitFor(async () => (await logLines()).length >= 3);
    // Each line once: the console capture does not record Brick's own print again.
    const byMessage = (a: { message: string }, b: { message: string }) =>
      a.message.localeCompare(b.message);
    expect((await logLines()).sort(byMessage)).toEqual([
      { trace: "listener log-created", message: "listener line hi" },
      { trace: "POST /api/notes/create", message: "request line hi" },
      { trace: "schedule tick", message: "schedule line" },
    ]);
    expect(read().split("[INFO] request line hi")).toHaveLength(2);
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
