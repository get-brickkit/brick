import { describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime, Option, Schema } from "effect";
import {
  Activity,
  DurableDeferred,
  Workflow,
  WorkflowEngine,
  defineDatabase,
  workflowEngine,
} from "../src";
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
  ...workflows: Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>[]
) {
  const database = defineDatabase({ tables: {}, postgres: url!, max: 3 });
  const engine = workflowEngine(database);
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
  return Workflow.make(name, {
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
        const reserved = yield* Activity.make({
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
        yield* Activity.make({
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
    const handler = (payload: { id: string }) =>
      Effect.gen(function* () {
        const reserved = yield* Activity.make({
          name: "reserve",
          success: Schema.String,
          execute: Effect.sync(() => {
            calls.push("reserve");
            return "reserved";
          }),
        });
        const charged = yield* Activity.make({
          name: "charge",
          success: Schema.String,
          execute: Effect.suspend(() => {
            if (crash) return Effect.never;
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
    await waitFor(() => calls.includes("reserve"));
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
        yield* Activity.make({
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
    const Approval = DurableDeferred.make(`approval_${name}`, {
      success: Schema.String,
    });
    const Review = Workflow.make(name, {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
    const handler = () => DurableDeferred.await(Approval);
    const executionId = await Effect.runPromise(
      Review.executionId({ id: "r1" }),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Review.execute({ id: "r1" }, { discard: true });
        yield* Effect.sleep(50);
        yield* DurableDeferred.succeed(Approval, {
          token: DurableDeferred.tokenFromExecutionId(Approval, {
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
    const database = defineDatabase({ tables: {}, postgres: url! });
    const rows = await Effect.runPromise(
      Effect.gen(function* () {
        const db: any = yield* database.Database;
        return (yield* db.execute(
          sql`select table_name from information_schema.tables where table_name = 'brick_workflow_state'`,
        )).rows;
      }).pipe(
        Effect.provide(Layer.merge(workflowEngine(database), database.layer)),
      ) as Effect.Effect<unknown[]>,
    );
    expect(rows).toHaveLength(1);
  });
});

suite("workflowEngine on Postgres, shared with other processes", () => {
  workflowEngineSuite(
    {
      database: () => defineDatabase({ tables: {}, postgres: url!, max: 3 }),
      name: () => {
        const name = `Suite_${unique()}`;
        cleanupAfterAll(
          `delete from brick_workflow_state where run_id in (select run_id from brick_workflow_state where key like 'execution/${name}/%')`,
        );
        return name;
      },
      rows: (query) => {
        const handle = defineDatabase({ tables: {}, postgres: url! });
        return Effect.runPromise(
          Effect.gen(function* () {
            const db: any = yield* handle.Database;
            return (yield* db.execute(sql.raw(query))).rows as Record<
              string,
              any
            >[];
          }).pipe(Effect.provide(handle.layer)) as Effect.Effect<
            Record<string, any>[]
          >,
        );
      },
    },
    describe,
  );
});
