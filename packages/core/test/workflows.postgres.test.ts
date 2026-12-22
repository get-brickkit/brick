import { describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime, Option, Schema } from "effect";
import * as Brick from "../src";
import { makeListener } from "../src/events/listener";
import { createEvents } from "../src/events/hub";
import {
  cleanupAfterAll,
  requireDatabase,
  unique,
  useDatabase,
} from "./postgres";
import { workflowEngineSuite } from "./workflow-engine-suite";

const url = requireDatabase("workflows.postgres");
const suite = url ? describe : describe.skip;
useDatabase();

/** A process: the engine over a fresh connection to the shared database, with the workflows' layers on top. */
function process_(
  ...workflows: Layer.Layer<never, never, Brick.WorkflowEngine.WorkflowEngine>[]
) {
  const database = Brick.Database("main", {
    tables: {},
    postgres: url!,
    max: 3,
  });
  const engine = Brick.workflowEngine(database);
  return Layer.mergeAll(
    engine,
    ...workflows.map((workflow) => Layer.provide(workflow, engine)),
  );
}

const waitFor = async (condition: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 300; i++) {
    if (await condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out");
};

/** A workflow named for this test, so a run an earlier test left unfinished is never replayed by it. */
function makeOrder() {
  const name = `Order_${unique()}`;
  // The engine's state is one shared table: remove this test's rows after.
  cleanupAfterAll(
    `delete from brick_workflow_state where key like '%${name}%' or value like '%${name}%'`,
  );
  return Brick.Workflow.make(name, {
    payload: { id: Schema.String },
    success: Schema.String,
    idempotencyKey: ({ id }) => id,
  });
}

suite("workflowEngine on Postgres", () => {
  it("runs a workflow with activities to its result, and keeps the result", async () => {
    const Order = makeOrder();
    const calls: string[] = [];
    const handler = (payload: { id: string }) =>
      Effect.gen(function* () {
        const reserved = yield* Brick.Activity.make({
          name: "reserve",
          success: Schema.String,
          execute: Effect.sync(() => {
            calls.push("reserve");
            return `reserved ${payload.id}`;
          }),
        });
        return `${reserved}, charged`;
      });
    const program = Effect.gen(function* () {
      const result = yield* Order.execute({ id: "o1" });
      expect(
        Option.isSome(
          yield* Order.poll(yield* Order.executionId({ id: "o1" })),
        ),
      ).toBe(true);
      return result;
    }).pipe(Effect.provide(process_(Order.toLayer(handler))));

    expect(await Effect.runPromise(program)).toBe("reserved o1, charged");
    expect(calls).toEqual(["reserve"]);
  });

  it("runs the same execution once, whatever number of times it is started", async () => {
    const Order = makeOrder();
    let runs = 0;
    const handler = () =>
      Effect.gen(function* () {
        yield* Brick.Activity.make({
          name: "once",
          execute: Effect.sync(() => void runs++),
        });
        return "done";
      });
    const program = Effect.all([
      Order.execute({ id: "same" }),
      Order.execute({ id: "same" }),
    ]).pipe(Effect.provide(process_(Order.toLayer(handler))));

    expect(await Effect.runPromise(program)).toEqual(["done", "done"]);
    expect(runs).toBe(1);
  });

  it("keeps an activity's result across a restart, and finishes the run", async () => {
    const Order = makeOrder();
    const calls: string[] = [];
    let crash = true;
    let charging = false;
    const handler = (payload: { id: string }) =>
      Effect.gen(function* () {
        const reserved = yield* Brick.Activity.make({
          name: "reserve",
          success: Schema.String,
          execute: Effect.sync(() => {
            calls.push("reserve");
            return "reserved";
          }),
        });
        const charged = yield* Brick.Activity.make({
          name: "charge",
          success: Schema.String,
          execute: Effect.suspend(() => {
            if (crash) {
              charging = true;
              return Effect.never;
            }
            calls.push("charge");
            return Effect.succeed(`charged ${payload.id}`);
          }),
        });
        return `${reserved}, ${charged}`;
      });

    const executionId = await Effect.runPromise(
      Order.executionId({ id: "o2" }),
    );
    // First process: the charge never answers, and the process goes away.
    const first = ManagedRuntime.make(process_(Order.toLayer(handler)));
    await first.runPromise(Order.execute({ id: "o2" }, { discard: true }));
    // Charge starts only once the reserve result is written: stopping sooner can rerun reserve.
    await waitFor(() => charging);
    await first.dispose();
    expect(calls).toEqual(["reserve"]);

    // Second process: the registration finds the unfinished run and replays it.
    crash = false;
    const second = ManagedRuntime.make(process_(Order.toLayer(handler)));
    try {
      const result = await second.runPromise(
        Effect.gen(function* () {
          for (let i = 0; i < 300; i++) {
            const polled = yield* Order.poll(executionId);
            if (Option.isSome(polled)) return polled.value;
            yield* Effect.sleep(10);
          }
          return undefined;
        }),
      );
      expect(calls).toEqual(["reserve", "charge"]);
      expect(result).toMatchObject({
        _tag: "Complete",
        exit: { _tag: "Success", value: "reserved, charged o2" },
      });
    } finally {
      await second.dispose();
    }
  });

  it("does not start a finished run again after a restart, and still polls its result", async () => {
    const Order = makeOrder();
    let runs = 0;
    const handler = () =>
      Effect.gen(function* () {
        yield* Brick.Activity.make({
          name: "work",
          execute: Effect.sync(() => void runs++),
        });
        return "done";
      });
    const executionId = await Effect.runPromise(
      Order.executionId({ id: "o3" }),
    );
    await Effect.runPromise(
      Order.execute({ id: "o3" }).pipe(
        Effect.provide(process_(Order.toLayer(handler))),
      ),
    );
    const polled = await Effect.runPromise(
      Effect.sleep(50).pipe(
        Effect.andThen(Order.poll(executionId)),
        Effect.provide(process_(Order.toLayer(handler))),
      ),
    );
    expect(runs).toBe(1);
    expect(polled).toMatchObject(
      Option.some({
        _tag: "Complete",
        exit: { _tag: "Success", value: "done" },
      }),
    );
  });

  it("keeps a completed durable deferred across a restart", async () => {
    const name = `Review_${unique()}`;
    cleanupAfterAll(
      `delete from brick_workflow_state where key like '%${name}%' or value like '%${name}%'`,
    );
    const Approval = Brick.DurableDeferred.make(`approval_${name}`, {
      success: Schema.String,
    });
    const Review = Brick.Workflow.make(name, {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
    const handler = () => Brick.DurableDeferred.await(Approval);
    const executionId = await Effect.runPromise(
      Review.executionId({ id: "r1" }),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Review.execute({ id: "r1" }, { discard: true });
        yield* Effect.sleep(50);
        yield* Brick.DurableDeferred.succeed(Approval, {
          token: Brick.DurableDeferred.tokenFromExecutionId(Approval, {
            workflow: Review,
            executionId,
          }),
          value: "approved",
        });
      }).pipe(Effect.provide(process_(Review.toLayer(handler)))),
    );

    const polled = await Effect.runPromise(
      Effect.gen(function* () {
        for (let i = 0; i < 300; i++) {
          const result = yield* Review.poll(executionId);
          if (Option.isSome(result)) return result.value;
          yield* Effect.sleep(10);
        }
        return undefined;
      }).pipe(Effect.provide(process_(Review.toLayer(handler)))),
    );
    expect(polled).toMatchObject({
      _tag: "Complete",
      exit: { _tag: "Success", value: "approved" },
    });
  });

  it("creates its table in the app's database", async () => {
    const database = Brick.Database("main", { tables: {}, postgres: url! });
    const rows = await Effect.runPromise(
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        return (yield* db.execute(
          sql`select table_name from information_schema.tables where table_name = 'brick_workflow_state'`,
        )).rows;
      }).pipe(
        Effect.provide(
          Layer.merge(Brick.workflowEngine(database), database.layer),
        ),
      ) as Effect.Effect<unknown[]>,
    );
    expect(rows).toHaveLength(1);
  });
});

/** Runs a query on the database at `target` and returns its rows. */
const rowsOn = (target: string) => (query: string) => {
  const handle = Brick.Database("handle", { tables: {}, postgres: target });
  return Effect.runPromise(
    Effect.gen(function* () {
      const db: any = yield* handle.Database;
      return (yield* db.execute(sql.raw(query))).rows as Record<string, any>[];
    }).pipe(Effect.provide(handle.layer)) as Effect.Effect<
      Record<string, any>[]
    >,
  );
};

suite("workflowEngine on Postgres, shared with other processes", () => {
  workflowEngineSuite(
    {
      database: () =>
        Brick.Database("main", { tables: {}, postgres: url!, max: 3 }),
      name: () => {
        const name = `Suite_${unique()}`;
        cleanupAfterAll(
          `delete from brick_workflow_state where run_id in (select run_id from brick_workflow_state where key like 'execution/${name}/%')`,
        );
        return name;
      },
      rows: rowsOn(url!),
      // A schema of its own, so a test that drops the state table drops only its copy.
      isolated: async () => {
        const schema = `wf_${unique()}`;
        await rowsOn(url!)(`create schema "${schema}"`);
        cleanupAfterAll(`drop schema if exists "${schema}" cascade`);
        const target = new URL(url!);
        target.searchParams.set("options", `-c search_path=${schema}`);
        return {
          database: () =>
            Brick.Database("main", {
              tables: {},
              postgres: target.href,
              max: 3,
            }),
          rows: rowsOn(target.href),
        };
      },
    },
    describe,
  );
});

suite("workflow listeners on Postgres", () => {
  it("runs no workflow in a process that only records events (dispatch: false), and leaves its runs to one that delivers", async () => {
    const suffix = unique();
    const outbox = Brick.outboxTable("postgres", { name: `outbox_${suffix}` });
    cleanupAfterAll(
      `drop table if exists "outbox_${suffix}"`,
      `delete from brick_workflow_state where run_id in (select run_id from brick_workflow_state where key like 'execution/BrickListener/fulfil_${suffix}/%')`,
    );
    const calls: string[] = [];
    let crash = true;
    const listener = () =>
      makeListener({
        name: `fulfil_${suffix}`,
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
    /** One process: events and the engine over the shared database. */
    const process_ = (dispatch: false | object) => {
      const database = Brick.Database("main", {
        postgres: url!,
        tables: { outbox },
        max: 5,
      });
      const service = Brick.Service(`wf_pg_${suffix}`, { database });
      const events = createEvents({ listeners: [listener()], dispatch }, [
        service,
      ]);
      const migrate = Layer.effectDiscard(Brick.syncSchema(database)).pipe(
        Layer.provide(database.layer),
      );
      const runtime = ManagedRuntime.make(
        events.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              database.layer,
              migrate,
              Brick.workflowEngine(database),
            ),
          ),
        ) as Layer.Layer<any, any, never>,
      );
      const hub = events.bind(runtime);
      const run = (effect: Effect.Effect<any, any, any>): Promise<any> =>
        runtime.runPromise(effect);
      return {
        runtime,
        hub,
        run,
        record: async (payload: unknown) => {
          const db: any = await run(database.Database);
          await run(
            Brick.Events.use((events) =>
              events.transaction(db, {}, (_tx, rec) =>
                rec("item.create", payload),
              ),
            ),
          );
        },
        query: async (text: string): Promise<any[]> =>
          (
            await run(
              Effect.flatMap(database.Database, (db: any) =>
                db.execute(sql.raw(text)),
              ),
            )
          ).rows,
      };
    };
    const states = (p: ReturnType<typeof process_>) =>
      p.query(
        `select status, owner from brick_workflow_state where key like 'execution/BrickListener/fulfil_${suffix}/%'`,
      );

    const first = process_({ timer: false });
    await first.record({ id: 1 });
    await first.hub.drain();
    await waitFor(() => calls.length === 1);
    await first.runtime.dispose();

    crash = false;
    const recording = process_(false);
    await recording.record({ id: 2 });
    await Bun.sleep(150);
    expect(calls).toEqual(["charge"]);
    expect(await states(recording)).toEqual([
      { status: "running", owner: null },
    ]);
    await recording.runtime.dispose();

    const delivering = process_({ timer: false });
    await delivering.hub.counts();
    await waitFor(() => calls.length === 2);
    await delivering.hub.drain();
    await waitFor(() => calls.length === 3);
    await delivering.runtime.dispose();
  });
});
