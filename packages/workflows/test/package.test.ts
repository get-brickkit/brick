// The package beside core: what an app without it carries, what an older app left, and what two copies of it do.
import { afterAll, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Effect, Layer, Schema } from "effect";
import * as Brick from "../../core/src";
import {
  OUTBOX_DDL,
  SCHEDULES_DDL,
  waitFor,
} from "../../core/test/events-helpers";
import { schedule, scheduleTable } from "@brickkit/schedules";
import {
  Activity,
  durable,
  DurableClock,
  WorkflowEngine,
  workflowEngine,
} from "../src";

// In this folder, so a copy and a bundle resolve core as the tests do.
const dir = mkdtempSync(join(import.meta.dir, ".package-test-"));
const folder = mkdtempSync(join(tmpdir(), "brick-workflows-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
});

const silent = { requestLogging: false, docs: false } as const;
const manual = { events: { dispatch: { timer: false } } } as const;

async function inputsOf(source: string) {
  const entry = join(dir, "app.ts");
  writeFileSync(entry, source);
  const built = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    metafile: true,
    external: ["@effect/sql-*", "drizzle-orm/effect-*"],
  });
  // Relative to the folder the tests run in.
  return Object.keys(built.metafile!.inputs).map((file) => resolve(file));
}

const ofWorkflows = (file: string) =>
  /workflows\/(src|dist)\/|effect\/(src|dist)\/(unstable\/)?workflow\//.test(
    file,
  );

it("is not in the bundle of an app without it, nor is effect/workflow", async () => {
  const without = await inputsOf(
    `import * as Brick from "@brickkit/core";
     import { schedule } from "@brickkit/schedules";
     const a = Brick.Service("a");
     a.listener({ name: "l", on: "x", run: () => null as never });
     schedule(a, { name: "s", every: "1h", run: () => null as never });
     export default Brick.App({ services: [a] });`,
  );
  expect(without.filter((file) => file.includes("core/src/"))).not.toEqual([]);
  expect(without.filter(ofWorkflows)).toEqual([]);
  const used = await inputsOf(
    `import { workflowEngine } from "@brickkit/workflows";
     console.log(workflowEngine);`,
  );
  expect(used.some((file) => /workflows\/src\//.test(file))).toBe(true);
  expect(used.some((file) => /effect\/dist\/.*workflow\//.test(file))).toBe(
    true,
  );
});

// What a listener and a schedule with `workflow: true` of 0.21 left when their process stopped in the sleep.
const LISTENER = "50a48c4e5361cdfadf5e78db412acf93";
const SCHEDULE = "d1c25ff43f4cecffb52b15214608fca1";
const DONE = '{"_tag":"Complete","exit":{"_tag":"Success","value":null}}';
const running = (payload: object) =>
  JSON.stringify({ payload, done: false, startedAt: 1798596140784 });
const ROWS: [key: string, value: string, status: string | null][] = [
  [
    `execution/BrickListener/refund/${LISTENER}`,
    running({
      id: "evt_01MB2AY7Q76M336ZV7SVCC8ARV",
      name: "orders.cancelled",
      payload: { id: "o1" },
      occurredAt: "2026-12-30T02:02:20.775Z",
      traceId: "tr_2a82a1b0-41cf-4a82-b83a-d8b649469bbb",
      listener: "refund",
      deliveryId: "evt_01MB2AY7Q76M336ZV7SVCC8ARV:refund",
    }),
    "running",
  ],
  [
    `execution/BrickSchedule/close-month/${SCHEDULE}`,
    running({
      schedule: "close-month",
      slot: "2026-12-30T02:02:20.778Z",
      trigger: "manual",
      runKey: "close-month:2026-12-30T02:02:20.778Z",
    }),
    "running",
  ],
  ...[LISTENER, SCHEDULE].flatMap((id): typeof ROWS => [
    [`activity/${id}/first/1`, DONE, null],
    [`activity-at/${id}/first/1`, "1798596140788", null],
    [`sleep/${id}/DurableClock/pause/1`, "1", null],
  ]),
];

function leftBy021(file: string) {
  const db = new Database(file);
  db.run(
    "create table brick_workflow_state (key text primary key, value text not null, run_id text, parent_id text, status text, owner text, lease_until bigint, finished_at bigint)",
  );
  for (const [key, value, status] of ROWS)
    db.run(
      "insert into brick_workflow_state (key, value, run_id, status) values (?, ?, ?, ?)",
      [key, value, key.includes(LISTENER) ? LISTENER : SCHEDULE, status],
    );
  const raw = drizzle({ client: db });
  raw.run(OUTBOX_DDL);
  raw.run(SCHEDULES_DDL);
  db.close();
}

/** A listener and a schedule with the same steps, made with the given copies of the package. */
function appOn(
  file: string,
  steps: string[],
  copies = { listener: durable, schedule: durable, engine: workflowEngine },
) {
  const database = Brick.Database("orders", {
    sqlite: file,
    tables: {
      outbox: Brick.outboxTable("sqlite"),
      schedules: scheduleTable("sqlite"),
    },
  });
  const orders = Brick.Service("orders", {
    database,
    uses: [WorkflowEngine.WorkflowEngine],
    events: { cancelled: Schema.Struct({ id: Schema.String }) },
  });
  const step = (name: string) =>
    Activity.make({
      name,
      execute: Effect.sync(() => void steps.push(name)),
    });
  const run = Effect.gen(function* () {
    yield* step("first");
    yield* DurableClock.sleep({ name: "pause", duration: "30 seconds" });
    yield* step("second");
  });
  orders.listener({
    name: "refund",
    on: orders.events.cancelled,
    run: copies.listener(() => run),
  });
  schedule(orders, {
    name: "close-month",
    every: "100d",
    enabled: false,
    run: copies.schedule(() => run),
  });
  return Brick.App({
    services: [orders],
    layer: copies.engine(database),
    ...silent,
    ...manual,
  });
}

it("finishes the runs that 0.21 left open, of a listener and a schedule", async () => {
  const file = join(folder, "old.db");
  leftBy021(file);
  const steps: string[] = [];
  const app = appOn(file, steps);
  try {
    await app.events!.drain();
    const runs = (await app.workflowRuns())!;
    await waitFor(
      async () => (await runs.list({ status: "completed" })).runs.length === 2,
    );
    expect(
      (await runs.list()).runs.map(({ id, workflow }) => [workflow, id]).sort(),
    ).toEqual([
      ["BrickListener/refund", LISTENER],
      ["BrickSchedule/close-month", SCHEDULE],
    ]);
    // What had finished did not run again.
    expect(steps).toEqual(["second", "second"]);
  } finally {
    await app.stop();
  }
});

it("works with two copies of the package", async () => {
  cpSync(join(import.meta.dir, "../src"), join(dir, "src"), {
    recursive: true,
    // Its `extends` is relative to where it was.
    filter: (file) => !file.endsWith("tsconfig.json"),
  });
  const other: typeof import("../src") = await import(
    join(dir, "src/index.ts")
  );
  expect(other.durable).not.toBe(durable);
  for (const [name, engine] of [
    ["one.db", workflowEngine],
    ["other.db", other.workflowEngine],
  ] as const) {
    const file = join(folder, name);
    leftBy021(file);
    const steps: string[] = [];
    const app = appOn(file, steps, {
      listener: durable,
      schedule: other.durable,
      engine,
    });
    try {
      await app.events!.drain();
      const runs = (await app.workflowRuns())!;
      await waitFor(
        async () =>
          (await runs.list({ status: "completed" })).runs.length === 2,
      );
      expect(steps).toEqual(["second", "second"]);
    } finally {
      await app.stop();
    }
  }
});

it("tells the tools once of a durable listener that a tool's event started, with two copies of core", async () => {
  const src = join(dir, "core-src");
  cpSync(join(import.meta.dir, "../../core/src"), src, {
    recursive: true,
    filter: (file) => !file.endsWith("tsconfig.json"),
  });
  // The app's copy. The package has the other one.
  const Other: typeof Brick = await import(join(src, "index.ts"));
  expect(Other.Service).not.toBe(Brick.Service);
  const file = join(folder, "tools.db");
  const db = new Database(file);
  drizzle({ client: db }).run(OUTBOX_DDL);
  db.close();
  const database = Other.Database("tools", {
    sqlite: file,
    tables: { outbox: Other.outboxTable("sqlite") },
  });
  const service = Other.Service("tools", {
    database,
    events: { failed: Schema.Struct({}) },
  });
  let runs = 0;
  service.listener({
    name: "stores",
    on: service.events.failed,
    run: durable(() =>
      Effect.sync(() => {
        runs++;
        throw new Error("listener");
      }),
    ),
  });
  const reports: string[] = [];
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const app: Brick.App = Other.App({
    services: [service],
    layer: Layer.mergeAll(
      workflowEngine(database),
      Other.background(
        "first",
        Effect.sync(() => {
          throw new Error("first");
        }),
      ),
      Other.reportFailures(({ error }) => {
        reports.push(error.message);
        // An end to the loop, so that a broken fix fails the test and does not hang it.
        return reports.length > 5
          ? undefined
          : app.runPromise(Other.emitEvent(service.events.failed, {}));
      }),
    ),
    ...silent,
    ...manual,
  } as never);
  try {
    await app.start();
    for (let round = 0; round < 15; round++) {
      await Bun.sleep(10);
      await app.events!.drain();
    }
    expect(runs).toBe(1);
    expect(reports).toEqual(["first"]);
  } finally {
    await app.stop();
    errors.mockRestore();
  }
});

it("refuses a durable function as an action", () => {
  expect(() =>
    Brick.Service("refund").action({
      name: "pay",
      public: true,
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      execute: durable(() => Effect.succeed({})),
    }),
  ).toThrow(
    "Service 'refund' action 'pay': durable() is for the run of a listener or a schedule",
  );
});
