import { afterAll, afterEach, expect, it, spyOn } from "bun:test";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { schedule, scheduleTable } from "../../schedules/src";

const BUILT_HOST = Symbol.for("brickkit.core.built-host");
const shared = globalThis as Record<symbol, unknown>;
// A CI may set them: one decides whether the app warns, the other its role.
const before = {
  VERCEL: process.env.VERCEL,
  BRICK_ROLE: process.env.BRICK_ROLE,
};
delete process.env.VERCEL;
delete process.env.BRICK_ROLE;
afterEach(() => {
  delete shared[BUILT_HOST];
  delete process.env.VERCEL;
  delete process.env.BRICK_ROLE;
});
afterAll(() => {
  for (const [name, value] of Object.entries(before))
    if (value !== undefined) process.env[name] = value;
});

const make = () => {
  const database = Brick.Database("jobs", {
    sqlite: ":memory:",
    tables: {
      outbox: Brick.outboxTable("sqlite"),
      schedules: scheduleTable("sqlite"),
    },
  });
  const jobs = Brick.Service("jobs", {
    database,
    events: { done: Schema.Struct({}) },
  });
  schedule(jobs, { name: "cleanup", every: "1h", run: () => Effect.void });
  schedule(jobs, {
    name: "paused",
    every: "1h",
    enabled: false,
    run: () => Effect.void,
  });
  jobs.listener({ name: "notify", on: "jobs.done", run: () => Effect.void });
  return Brick.App({ services: [jobs], requestLogging: false, docs: false });
};

async function warnings(named: boolean) {
  process.env.VERCEL = "1";
  if (named) shared[BUILT_HOST] = "vercel";
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const app = make();
  try {
    await app.fetch(new Request("http://localhost/_health"));
    await app.fetch(new Request("http://localhost/_health"));
    await app.start();
    return warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("Vercel"));
  } finally {
    warn.mockRestore();
    await app.stop();
  }
}

it("says once what a Vercel Function does not run, when no build named a host", async () => {
  expect(await warnings(false)).toEqual([
    "[Brick] This app runs on Vercel, where these do not run by themselves: the schedule 'jobs.cleanup', the listener 'jobs.notify'. Run a worker on this database with BRICK_ROLE=worker, and set BRICK_ROLE=api here.",
  ]);
});

it("says nothing when the build named a host", async () => {
  expect(await warnings(true)).toEqual([]);
});

it("says nothing of an app with the role api", async () => {
  process.env.BRICK_ROLE = "api";
  expect(await warnings(false)).toEqual([]);
});
