import { expect, it } from "bun:test";
import { files, s3 } from "@brickkit/files";
import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";
import { check, needsFrom, roleFor, type Need } from "../src/host-check";
import { schedule, scheduleTable } from "@brickkit/schedules";
import { durable, workflowEngine } from "@brickkit/workflows";
import { rawSocket, socket } from "@brickkit/sockets";

const limit = { per: "ip", max: 1, windowMs: 1000 };

it("asks a loaded app what it uses", async () => {
  const database = Brick.Database("jobs", {
    sqlite: "./jobs.db",
    tables: { schedules: scheduleTable("sqlite") },
  });
  const uploads = files("uploads", {
    driver: s3({ local: "./uploads" }),
  });
  const jobs = Brick.Service("jobs", { database, uses: [uploads] });
  const run = () => Effect.void;
  schedule(jobs, { name: "often", every: "10s", run });
  schedule(jobs, { name: "seconds", cron: "*/10 * * * * *", run });
  schedule(jobs, { name: "minutely", cron: "* * * * *", run });
  schedule(jobs, { name: "hourly", every: "1h", run });
  schedule(jobs, { name: "off", every: "1h", enabled: false, run });
  jobs.action({
    name: "go",
    method: "GET",
    path: "/go",
    public: true,
    rateLimit: [limit],
    execute: run,
  } as never);
  socket(jobs, {
    name: "live",
    path: "/live",
    public: true,
    client: {},
    server: {},
  } as never);
  rawSocket(jobs, {
    name: "feed",
    path: "/feed",
    public: true,
    message: run,
  } as never);
  const loop = Brick.background("tick", Effect.void, { every: "1 hour" });
  const app = Brick.App({
    services: [jobs],
    storage: Brick.Storage({ driver: Brick.memory() }),
    layer: loop,
  });
  const needs = await needsFrom(app, import.meta.path);
  const of = (kind: Need["kind"]) =>
    needs.filter((need) => need.kind === kind).map(({ name }) => name);
  expect(
    needs
      .filter((need) => need.kind === "schedule")
      .map(({ name, subMinute }) => [name, subMinute]),
  ).toEqual([
    ["often", true],
    ["seconds", true],
    ["minutely", false],
    ["hourly", false],
  ]);
  expect(of("socket")).toEqual(["live"]);
  expect(of("broker")).toEqual(["live"]);
  expect(of("rawSocket")).toEqual(["feed"]);
  expect(of("database")).toContain("jobs");
  expect(of("files")).toEqual(["uploads"]);
  expect(of("memory")).toHaveLength(1);
  expect(of("background")).toHaveLength(1);
  expect(of("values")).toHaveLength(0);
  expect(of("listenerMemory")).toHaveLength(0);
});

it("leaves out what the app itself leaves to another process", async () => {
  const kinds = async (options: Partial<Brick.AppOptions>) => {
    const database = Brick.Database("later", {
      postgres: "postgres://localhost/later",
      tables: { schedules: scheduleTable("postgres") },
    });
    const later = Brick.Service("later", { database });
    schedule(later, { name: "often", every: "10s", run: () => Effect.void });
    const app = Brick.App({
      services: [later],
      layer: Brick.background("tick", Effect.void, { every: "1 hour" }),
      ...options,
    } as never);
    return (await needsFrom(app, import.meta.path)).flatMap(({ kind, left }) =>
      left ? [] : [kind],
    );
  };
  const workflowKinds = async () => {
    const database = Brick.Database("runs", {
      postgres: "postgres://localhost/runs",
      tables: { schedules: scheduleTable("postgres") },
    });
    const runs = Brick.Service("runs", { database });
    schedule(runs, {
      name: "daily",
      every: "1d",
      run: durable(() => Effect.void),
    });
    const app = Brick.App({
      services: [runs],
      layer: workflowEngine(database),
      events: { dispatch: false },
    } as never);
    return (await needsFrom(app, import.meta.path)).flatMap(({ kind, left }) =>
      left ? [] : [kind],
    );
  };
  expect(await kinds({})).toEqual(
    expect.arrayContaining(["schedule", "background"]),
  );
  expect(
    roleFor(
      [
        { kind: "background", left: true },
        { kind: "engine", left: true },
      ],
      { name: "vercel", background: "elsewhere" },
    ),
  ).toEqual({});
  const role = await kinds({ role: "api" });
  expect(role).not.toContain("schedule");
  expect(role).not.toContain("background");
  const recording = await kinds({ events: { dispatch: false } });
  expect(recording).not.toContain("schedule");
  expect(recording).toContain("background");
  expect(await workflowKinds()).toEqual(expect.arrayContaining(["engine"]));
  expect(await workflowKinds()).not.toContain("workflow");
});

it("tells the missing storage of listeners from the one of requests", async () => {
  const needs = async (limited: boolean) => {
    const database = Brick.Database("told", {
      postgres: "postgres://localhost/told",
      tables: { outbox: Brick.outboxTable("postgres") },
    });
    const told = Brick.Service("told", {
      database,
      events: { made: Schema.Struct({}) },
    });
    told.listener({
      name: "paced",
      on: told.events.made,
      rateLimit: { max: 1, windowMs: 1000 },
      run: () => Effect.void,
    } as never);
    if (limited)
      told.action({
        name: "go",
        public: true,
        rateLimit: [limit],
        execute: () => Effect.void,
      } as never);
    return needsFrom(Brick.App({ services: [told] }), import.meta.path);
  };
  const elsewhere = { name: "vercel", background: "elsewhere" } as const;
  const listeners = await needs(false);
  expect(listeners.map(({ kind }) => kind)).toContain("listenerStorage");
  expect(check(listeners, elsewhere)).toEqual([]);
  expect(
    check(await needs(true), elsewhere).map(({ need }) => need.kind),
  ).toEqual(["storage"]);
});

it("keeps the role api for a worker's app that has dispatch off and a loop", async () => {
  const database = Brick.Database("off", {
    postgres: "postgres://localhost/off",
    tables: { schedules: scheduleTable("postgres") },
  });
  const off = Brick.Service("off", { database });
  schedule(off, { name: "daily", every: "1d", run: () => Effect.void });
  const app = Brick.App({
    services: [off],
    events: { dispatch: false },
    layer: Brick.background("tick", Effect.void, { every: "1 hour" }),
  } as never);
  expect(
    roleFor(await needsFrom(app, import.meta.path), {
      name: "vercel",
      background: "elsewhere",
    }),
  ).toEqual({ role: "api" });
});

it("takes SQLite in memory for no file, also as a URI", async () => {
  for (const [sqlite, kind] of [
    [":memory:", "connection"],
    ["file:app?mode=memory&cache=shared", "connection"],
    ["file:app.db?mode=ro", "database"],
  ] as const) {
    const database = Brick.Database("kept", { sqlite, tables: {} });
    const app = Brick.App({ services: [Brick.Service("kept", { database })] });
    expect([
      sqlite,
      (await needsFrom(app, import.meta.path))
        .filter(({ name }) => name === "kept")
        .map((need) => need.kind),
    ]).toEqual([sqlite, [kind]]);
  }
});
