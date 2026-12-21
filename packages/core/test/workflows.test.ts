import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime, Option, Schema } from "effect";
import * as Brick from "../src";
import { workflowEngineSuite } from "./workflow-engine-suite";

const dir = mkdtempSync(join(tmpdir(), "brick-workflows-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const newDatabase = (file = join(dir, `db-${++files}.sqlite`)) => ({
  file,
  database: Brick.Database("newDatabase", { tables: {}, sqlite: file }),
});

/** One process: the engine over the database, with the workflows' layers on top, built and torn down on demand. */
function process_(
  database: ReturnType<typeof newDatabase>["database"],
  ...workflows: Layer.Layer<never, never, Brick.WorkflowEngine.WorkflowEngine>[]
) {
  const engine = Brick.workflowEngine(database);
  return Layer.mergeAll(
    engine,
    ...workflows.map((workflow) => Layer.provide(workflow, engine)),
  );
}

const waitFor = async (condition: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out");
};

const Order = Brick.Workflow.make("Order", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
});

describe("workflowEngine", () => {
  it("runs a workflow with activities to its result", async () => {
    const { database } = newDatabase();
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
    }).pipe(Effect.provide(process_(database, Order.toLayer(handler))));

    expect(await Effect.runPromise(program)).toBe("reserved o1, charged");
    expect(calls).toEqual(["reserve"]);
  });

  it("runs the same execution once, whatever number of times it is started", async () => {
    const { database } = newDatabase();
    let runs = 0;
    const handler = () =>
      Effect.gen(function* () {
        yield* Brick.Activity.make({
          name: "once",
          execute: Effect.sync(() => void runs++),
        });
        return "done";
      });
    const program = Effect.gen(function* () {
      const [a, b] = yield* Effect.all([
        Order.execute({ id: "same" }),
        Order.execute({ id: "same" }),
      ]);
      return [a, b];
    }).pipe(Effect.provide(process_(database, Order.toLayer(handler))));

    expect(await Effect.runPromise(program)).toEqual(["done", "done"]);
    expect(runs).toBe(1);
  });

  it("keeps an activity's result across a restart, and finishes the run", async () => {
    const { file } = newDatabase();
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

    // First process: the charge never answers, and the process goes away.
    const executionId = await Effect.runPromise(
      Order.executionId({ id: "o2" }),
    );
    const first = ManagedRuntime.make(
      process_(newDatabase(file).database, Order.toLayer(handler)),
    );
    await first.runPromise(Order.execute({ id: "o2" }, { discard: true }));
    // Charge starts only once the reserve result is written: stopping sooner can rerun reserve.
    await waitFor(() => charging);
    await first.dispose();
    expect(calls).toEqual(["reserve"]);

    // Second process: the registration finds the unfinished run and replays it.
    crash = false;
    const second = ManagedRuntime.make(
      process_(newDatabase(file).database, Order.toLayer(handler)),
    );
    try {
      const result = await second.runPromise(
        Effect.gen(function* () {
          for (let i = 0; i < 200; i++) {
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

  it("does not start a finished run again after a restart", async () => {
    const { file } = newDatabase();
    let runs = 0;
    const handler = () =>
      Effect.gen(function* () {
        yield* Brick.Activity.make({
          name: "work",
          execute: Effect.sync(() => void runs++),
        });
        return "done";
      });
    const first = newDatabase(file).database;
    await Effect.runPromise(
      Order.execute({ id: "o3" }).pipe(
        Effect.provide(process_(first, Order.toLayer(handler))),
      ),
    );
    const second = newDatabase(file).database;
    await Effect.runPromise(
      Effect.sleep(50).pipe(
        Effect.provide(process_(second, Order.toLayer(handler))),
      ),
    );
    expect(runs).toBe(1);
  });

  it("polls a finished run for its result after a restart", async () => {
    const { file } = newDatabase();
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
      Order.executionId({ id: "o4" }),
    );
    await Effect.runPromise(
      Order.execute({ id: "o4" }).pipe(
        Effect.provide(
          process_(newDatabase(file).database, Order.toLayer(handler)),
        ),
      ),
    );
    const polled = await Effect.runPromise(
      Order.poll(executionId).pipe(
        Effect.provide(
          process_(newDatabase(file).database, Order.toLayer(handler)),
        ),
      ),
    );
    expect(polled).toMatchObject(
      Option.some({
        _tag: "Complete",
        exit: { _tag: "Success", value: "done" },
      }),
    );
    expect(runs).toBe(1);
  });

  it("keeps a completed durable deferred across a restart", async () => {
    const { file } = newDatabase();
    const Approval = Brick.DurableDeferred.make("approval", {
      success: Schema.String,
    });
    const Review = Brick.Workflow.make("Review", {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
    const handler = () => Brick.DurableDeferred.await(Approval);
    const executionId = await Effect.runPromise(
      Review.executionId({ id: "r1" }),
    );

    const first = newDatabase(file).database;
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Review.execute({ id: "r1" }, { discard: true });
        yield* Effect.sleep(20);
        yield* Brick.DurableDeferred.succeed(Approval, {
          token: Brick.DurableDeferred.tokenFromExecutionId(Approval, {
            workflow: Review,
            executionId,
          }),
          value: "approved",
        });
      }).pipe(Effect.provide(process_(first, Review.toLayer(handler)))),
    );

    const second = newDatabase(file).database;
    const polled = await Effect.runPromise(
      Effect.gen(function* () {
        for (let i = 0; i < 200; i++) {
          const result = yield* Review.poll(executionId);
          if (Option.isSome(result)) return result.value;
          yield* Effect.sleep(10);
        }
        return undefined;
      }).pipe(Effect.provide(process_(second, Review.toLayer(handler)))),
    );
    expect(polled).toMatchObject({
      _tag: "Complete",
      exit: { _tag: "Success", value: "approved" },
    });
  });

  it("resumes a short durable clock with the time that was left after a restart", async () => {
    const { file } = newDatabase();
    const Cooldown = Brick.Workflow.make("Cooldown", {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
    // Under the 60 s default threshold, so this sleeps in memory.
    const handler = () =>
      Brick.DurableClock.sleep({ name: "cool", duration: "1500 millis" }).pipe(
        Effect.as("cooled"),
      );
    const executionId = await Effect.runPromise(
      Cooldown.executionId({ id: "c1" }),
    );
    const first = ManagedRuntime.make(
      process_(newDatabase(file).database, Cooldown.toLayer(handler)),
    );
    await first.runPromise(Cooldown.execute({ id: "c1" }, { discard: true }));
    await Bun.sleep(900);
    await first.dispose();

    const second = ManagedRuntime.make(
      process_(newDatabase(file).database, Cooldown.toLayer(handler)),
    );
    const started = Date.now();
    try {
      const result = await second.runPromise(
        Effect.gen(function* () {
          for (let i = 0; i < 300; i++) {
            const polled = yield* Cooldown.poll(executionId);
            if (Option.isSome(polled)) return polled.value;
            yield* Effect.sleep(10);
          }
          return undefined;
        }),
      );
      expect(result).toMatchObject({
        _tag: "Complete",
        exit: { _tag: "Success", value: "cooled" },
      });
      // About 600 ms were left; the full 1500 ms would show a restart that began again.
      expect(Date.now() - started).toBeLessThan(1200);
    } finally {
      await second.dispose();
    }
  });

  it("writes the end of a run again when the write failed, and meanwhile keeps the lease", async () => {
    const { database, file } = newDatabase();
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const handle = Brick.Database("handle", { tables: {}, sqlite: file });
    const run = (query: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const db: any = yield* handle.Database;
          return (yield* db.all(sql.raw(query))) as Record<string, any>[];
        }).pipe(Effect.provide(handle.layer)) as Effect.Effect<
          Record<string, any>[]
        >,
      );
    const engine = Brick.workflowEngine(database, {
      leaseMs: 400,
      retention: false,
    });
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        engine,
        Layer.provide(
          Order.toLayer((() => Effect.succeed("ok")) as any) as Layer.Layer<
            never,
            never,
            Brick.WorkflowEngine.WorkflowEngine
          >,
          engine,
        ),
      ),
    );
    try {
      await runtime.runPromise(Effect.void);
      // The database refuses to end a run, as when it is full or gone for a moment.
      await run(
        `create trigger refuse_done before update of status on brick_workflow_state when new.status = 'done' begin select raise(abort, 'disk full'); end`,
      );
      expect(await runtime.runPromise(Order.execute({ id: "w1" }))).toBe("ok");
      await runtime.runPromise(Effect.sleep(500));
      expect(
        await run(`select status, owner from brick_workflow_state`),
      ).toMatchObject([{ status: "running", owner: expect.any(String) }]);
      // Until the end is saved, this process still answers for the run it finished.
      expect(
        Option.isSome(
          await runtime.runPromise(
            Effect.flatMap(Order.executionId({ id: "w1" }), (id) =>
              Order.poll(id),
            ),
          ),
        ),
      ).toBe(true);

      await run(`drop trigger refuse_done`);
      await waitFor(
        async () =>
          (await run(`select status from brick_workflow_state`))[0]?.status ===
          "done",
      );
      expect(
        await run(`select owner, lease_until from brick_workflow_state`),
      ).toEqual([{ owner: null, lease_until: null }]);
    } finally {
      quiet.mockRestore();
      await runtime.dispose();
    }
  });

  it("creates its table in the app's database", async () => {
    const { database } = newDatabase();
    const rows = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* database.Database;
        return yield* db.all(
          sql`select name from sqlite_master where name = 'brick_workflow_state'`,
        );
      }).pipe(
        Effect.provide(
          Layer.merge(Brick.workflowEngine(database), database.layer),
        ),
      ),
    );
    expect(rows).toHaveLength(1);
  });
});

describe("workflowEngine on SQLite", () => {
  const file = join(dir, "suite.sqlite");
  const database = () => Brick.Database("main", { tables: {}, sqlite: file });
  let names = 0;
  workflowEngineSuite({
    database,
    name: () => `Suite${++names}`,
    rows: (query: string) => {
      const handle = database();
      return Effect.runPromise(
        Effect.gen(function* () {
          const db: any = yield* handle.Database;
          return (yield* db.all(sql.raw(query))) as Record<string, any>[];
        }).pipe(Effect.provide(handle.layer)) as Effect.Effect<
          Record<string, any>[]
        >,
      );
    },
  });
});
