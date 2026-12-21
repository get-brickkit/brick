import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime } from "effect";
import * as Brick from "../src";
import { makeListener } from "../src/events/listener";
import { makeSchedule } from "../src/schedules/schedule";
import { createEvents } from "../src/events/hub";
import { OUTBOX_DDL, SCHEDULES_DDL, waitFor } from "./events-helpers";

const outbox = Brick.outboxTable("sqlite");
const schedules = Brick.scheduleTable("sqlite");

const dir = mkdtempSync(join(tmpdir(), "brick-events-workflows-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
let serial = 0;
const runtimes: { dispose(): Promise<void> }[] = [];
let quiet: ReturnType<typeof spyOn>;
beforeEach(() => {
  quiet = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  quiet.mockRestore();
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
});

/** One process: events over the database in `file`, with a workflow engine in the app's layer unless `engine` is false. */
function process_(
  file: string,
  options: Parameters<typeof createEvents>[0],
  { engine = true }: { engine?: boolean } = {},
) {
  const database = Brick.Database("main", {
    tables: { outbox, schedules },
    sqlite: file,
  });
  const service = Brick.Service(`wf_events_${++serial}`, { database });
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db: any) =>
      Effect.andThen(db.run(OUTBOX_DDL), db.run(SCHEDULES_DDL)),
    ),
  ).pipe(Layer.provide(database.layer)) as Layer.Layer<never, any, never>;
  const base = Layer.mergeAll(
    database.layer,
    migrate,
    ...(engine ? [Brick.workflowEngine(database)] : []),
  );
  const events = createEvents(
    { dispatch: { timer: false, maxBackoffMs: 1 }, ...options },
    [service],
  );
  const runtime = ManagedRuntime.make(
    events.layer.pipe(Layer.provideMerge(base)) as Layer.Layer<any, any, never>,
  );
  runtimes.push(runtime);
  const hub = events.bind(runtime);
  const run = <A, E>(effect: Effect.Effect<A, E, any>): Promise<A> =>
    runtime.runPromise(effect as Effect.Effect<A, E, never>);
  const db = () =>
    run(Effect.flatMap(database.Database, (db) => Effect.succeed(db)));
  const record = async (name = "item.create", payload: unknown = { id: 1 }) => {
    const handle = await db();
    // The same recorder the services' writes use.
    await run(
      Brick.Events.use((hub) =>
        hub.transaction(
          handle,
          { traceId: "tr_1", source: "wf.test" },
          (_tx, rec) => rec(name, payload),
        ),
      ),
    );
  };
  const rows = async (): Promise<any[]> => {
    const handle: any = await db();
    return run(handle.select().from(outbox));
  };
  return { events, hub, run, record, rows, runtime, database };
}

const newFile = () => join(dir, `db-${++files}.sqlite`);

describe("workflow listeners", () => {
  it("refuses a workflow flag that is not true or false", () => {
    expect(() =>
      makeListener({
        name: "a",
        on: "x",
        workflow: "nope" as never,
        run: () => Effect.void,
      }),
    ).toThrow("workflow must be true or false");
  });

  it("describes a listener as a workflow", () => {
    const { events } = process_(newFile(), {
      listeners: [
        makeListener({
          name: "fulfil",
          on: "item.create",
          workflow: true,
          run: () => Effect.void,
        }),
        makeListener({ name: "plain", on: "x", run: () => Effect.void }),
      ],
    });
    expect(events.describe().listeners).toEqual([
      { name: "fulfil", on: ["item.create"], kind: "workflow" },
      { name: "plain", on: ["x"], kind: "handler" },
    ]);
  });

  it("needs a workflow engine in the app's layer", async () => {
    const { hub } = process_(
      newFile(),
      {
        listeners: [
          makeListener({
            name: "fulfil",
            on: "item.create",
            workflow: true,
            run: () => Effect.void,
          }),
        ],
      },
      { engine: false },
    );
    await expect(hub.drain()).rejects.toThrow(
      "Event listener 'fulfil' runs a workflow, so the app's layer needs a workflow engine",
    );
  });

  it("reports the missing workflow engine when the app starts, also with dispatch: false", async () => {
    const { hub } = process_(
      newFile(),
      {
        listeners: [
          makeListener({
            name: "fulfil",
            on: "item.create",
            workflow: true,
            run: () => Effect.void,
          }),
        ],
        dispatch: false,
      },
      { engine: false },
    );
    await expect(hub.counts()).rejects.toThrow(
      "Event listener 'fulfil' runs a workflow, so the app's layer needs a workflow engine",
    );
  });

  it("starts one run per delivery, with the delivery and no attempt, and counts the delivery done", async () => {
    const seen: any[] = [];
    const { hub, record, rows } = process_(newFile(), {
      listeners: [
        makeListener({
          name: "fulfil",
          on: "item.create",
          workflow: true,
          run: (event) => Effect.sync(() => void seen.push(event)),
        }),
      ],
    });
    await record();
    const [pending] = await rows();
    await hub.drain();
    await waitFor(() => seen.length === 1);
    expect(seen[0]).toEqual({
      id: pending.eventId,
      name: "item.create",
      payload: { id: 1 },
      occurredAt: pending.occurredAt.toISOString(),
      traceId: "tr_1",
      source: "wf.test",
      listener: "fulfil",
      deliveryId: `${pending.eventId}:fulfil`,
    });
    expect(seen[0]).not.toHaveProperty("attempt");
    expect((await rows())[0]).toMatchObject({ status: "delivered" });
  });

  it("names the run after the delivery, so a delivery tried again starts no second run", async () => {
    let started = 0;
    const { hub, record, rows, run, database } = process_(newFile(), {
      listeners: [
        makeListener({
          name: "fulfil",
          on: "item.create",
          workflow: true,
          run: () =>
            Brick.Activity.make({
              name: "start",
              execute: Effect.sync(() => void started++),
            }),
        }),
      ],
    });
    await record();
    await hub.drain();
    await waitFor(() => started === 1);
    // Put the delivery back in line, as a failed start would have left it.
    await run(
      Effect.flatMap(database.Database, (db: any) =>
        db.update(outbox).set({ status: "pending", deliveredAt: null }),
      ),
    );
    await hub.drain();
    await Bun.sleep(50);
    expect(started).toBe(1);
    expect((await rows())[0]).toMatchObject({ status: "delivered" });
  });

  it("gives the run the services of the app's layer", async () => {
    const seen: string[] = [];
    const { hub, record } = process_(newFile(), {
      listeners: [
        makeListener({
          name: "fulfil",
          on: "item.create",
          workflow: true,
          run: ({ name }) => Effect.sync(() => void seen.push(name)),
        }),
      ],
    });
    await record();
    await hub.drain();
    await waitFor(() => seen.length === 1);
    expect(seen).toEqual(["item.create"]);
  });

  it("logs a failing run, records it as failed, and does not retry the delivery: the workflow retries its own steps", async () => {
    const { hub, record, rows, run, database } = process_(newFile(), {
      listeners: [
        makeListener({
          name: "fulfil",
          on: "item.create",
          workflow: true,
          run: () => Effect.die(new Error("charge declined")),
        }),
      ],
    });
    await record();
    await hub.drain();
    await waitFor(() =>
      quiet.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes("Workflow listener 'fulfil' failed"),
      ),
    );
    expect((await rows())[0]).toMatchObject({
      status: "delivered",
      attempts: 1,
    });
    expect(await hub.drain()).toBe(0);
    await waitFor(async () => (await states()).length === 1);
    expect((await states())[0]).toMatchObject({ status: "failed" });
    expect(JSON.parse((await states())[0].value).error).toContain(
      "charge declined",
    );

    async function states(): Promise<any[]> {
      return run(
        Effect.flatMap(database.Database, (db: any) =>
          db.all(
            sql.raw(
              "select status, value from brick_workflow_state where key like 'execution/BrickListener/fulfil/%' and status in ('failed', 'done')",
            ),
          ),
        ),
      );
    }
  });

  it("resumes a run after a restart, without repeating the steps that finished", async () => {
    const file = newFile();
    const calls: string[] = [];
    let crash = true;
    let charging = false;
    const listener = () =>
      makeListener({
        name: "fulfil",
        on: "item.create",
        workflow: true,
        run: () =>
          Effect.gen(function* () {
            yield* Brick.Activity.make({
              name: "reserve",
              execute: Effect.sync(() => void calls.push("reserve")),
            });
            yield* Brick.Activity.make({
              name: "charge",
              execute: Effect.suspend(() => {
                if (crash) {
                  charging = true;
                  return Effect.never;
                }
                calls.push("charge");
                return Effect.void;
              }),
            });
          }),
      });

    const first = process_(file, { listeners: [listener()] });
    await first.record();
    await first.hub.drain();
    // Charge starts only once the reserve result is written: stopping sooner can rerun reserve.
    await waitFor(() => charging);
    await first.runtime.dispose();
    expect(calls).toEqual(["reserve"]);

    // The second process finds the unfinished run when its engine registers the workflow.
    crash = false;
    const second = process_(file, { listeners: [listener()] });
    await second.hub.counts();
    await waitFor(() => calls.includes("charge"));
    expect(calls).toEqual(["reserve", "charge"]);
  });

  it("runs no workflow in a process that only records events (dispatch: false), and leaves its runs to one that delivers", async () => {
    const file = newFile();
    const calls: string[] = [];
    let crash = true;
    const listener = () =>
      makeListener({
        name: "fulfil",
        on: "item.create",
        workflow: true,
        run: () =>
          Brick.Activity.make({
            name: "charge",
            execute: Effect.suspend(() => {
              calls.push("charge");
              return crash ? Effect.never : Effect.void;
            }),
          }),
      });
    const first = process_(file, { listeners: [listener()] });
    await first.record();
    await first.hub.drain();
    await waitFor(() => calls.length === 1);
    await first.runtime.dispose();

    // A recording process takes no run, and starts none for what it records.
    crash = false;
    const recording = process_(file, {
      listeners: [listener()],
      dispatch: false,
    });
    await recording.record("item.create", { id: 2 });
    await recording.hub.counts();
    await Bun.sleep(150);
    expect(calls).toEqual(["charge"]);
    expect(
      await recording.run(
        Effect.flatMap(recording.database.Database, (db: any) =>
          db.all(
            sql.raw(
              "select status, owner from brick_workflow_state where key like 'execution/%'",
            ),
          ),
        ),
      ),
    ).toEqual([{ status: "running", owner: null }]);
    expect(await recording.rows()).toHaveLength(2);
    expect(
      (await recording.rows()).filter((row) => row.status === "pending"),
    ).toHaveLength(1);

    // A process that delivers takes the unfinished run.
    const delivering = process_(file, { listeners: [listener()] });
    await delivering.hub.counts();
    await waitFor(() => calls.length === 2);
    await delivering.hub.drain();
    await waitFor(() => calls.length === 3);
  });

  it("sleeps a short durable clock only the time that was left after a restart", async () => {
    const file = newFile();
    const done: number[] = [];
    const listener = () =>
      makeListener({
        name: "fulfil",
        on: "item.create",
        workflow: true,
        run: () =>
          Brick.DurableClock.sleep({
            name: "settle",
            duration: "1500 millis",
          }).pipe(
            Effect.andThen(Effect.sync(() => void done.push(Date.now()))),
          ),
      });
    const first = process_(file, { listeners: [listener()] });
    await first.record();
    await first.hub.drain();
    await Bun.sleep(900);
    await first.runtime.dispose();

    const resumed = Date.now();
    const second = process_(file, { listeners: [listener()] });
    await second.hub.counts();
    await waitFor(() => done.length === 1, 3000);
    expect(done[0]! - resumed).toBeLessThan(1200);
  });
});

describe("workflow schedules", () => {
  it("describes a schedule as a workflow, and refuses a workflow flag that is not a boolean", () => {
    const nightly = makeSchedule({
      name: "nightly",
      every: "1d",
      workflow: true,
      run: () => Effect.void,
    });
    expect(nightly.workflow).toBe(true);
    expect(
      makeSchedule({ name: "plain", every: "1d", run: () => Effect.void })
        .workflow,
    ).toBe(false);
    expect(() =>
      makeSchedule({
        name: "bad",
        every: "1d",
        workflow: "yes" as never,
        run: () => Effect.void,
      }),
    ).toThrow("workflow must be true or false");
    const { events } = process_(newFile(), { schedules: [nightly] });
    expect(events.describe().schedules).toEqual([
      { name: "nightly", kind: "workflow", every: 86_400_000, enabled: true },
    ]);
  });

  it("needs a workflow engine in the app's layer", async () => {
    const { hub } = process_(
      newFile(),
      {
        schedules: [
          makeSchedule({
            name: "nightly",
            every: "1d",
            workflow: true,
            run: () => Effect.void,
          }),
        ],
      },
      { engine: false },
    );
    await expect(hub.schedules!.drain()).rejects.toThrow(
      "Schedule 'nightly' runs a workflow, so the app's layer needs a workflow engine",
    );
  });

  it("starts one run per due time, keyed by the slot", async () => {
    const seen: any[] = [];
    const { hub } = process_(newFile(), {
      schedules: [
        makeSchedule({
          name: "nightly",
          every: "1d",
          workflow: true,
          run: (run) => Effect.sync(() => void seen.push(run)),
        }),
      ],
    });
    expect(await hub.schedules!.drain()).toBe(1);
    await waitFor(() => seen.length === 1);
    expect(seen[0]).toEqual({
      schedule: "nightly",
      slot: seen[0].slot,
      trigger: "schedule",
      runKey: `nightly:${seen[0].slot}`,
    });
    expect(seen[0]).not.toHaveProperty("attempt");
    const [state] = await hub.schedules!.list();
    expect(state!.kind).toBe("workflow");
    expect(state!.runs[0]!.outcome).toBe("succeeded");
    // Nothing is due again today.
    expect(await hub.schedules!.drain()).toBe(0);
    expect(seen).toHaveLength(1);
  });

  it("runs a schedule's workflow on a manual trigger too", async () => {
    const seen: any[] = [];
    const { hub } = process_(newFile(), {
      schedules: [
        makeSchedule({
          name: "report",
          every: "1d",
          enabled: false,
          workflow: true,
          run: (run) => Effect.sync(() => void seen.push(run.trigger)),
        }),
      ],
    });
    expect(await hub.schedules!.trigger("report")).toBe(true);
    await hub.schedules!.drain();
    await waitFor(() => seen.length === 1);
    expect(seen).toEqual(["manual"]);
  });
});
