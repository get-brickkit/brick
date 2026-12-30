import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import * as Brick from "../../core/src";
import { waitFor } from "../../core/test/events-helpers";
import { workflowEngineSuite } from "./workflow-engine-suite";
import { DurableClock, Workflow, WorkflowEngine, workflowEngine } from "../src";

const dir = mkdtempSync(join(tmpdir(), "brick-workflows-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const newDatabase = (file = join(dir, `db-${++files}.sqlite`)) => ({
  file,
  database: Brick.Database("newDatabase", { tables: {}, sqlite: file }),
});

/** Runs a query on the database in `file` and returns its rows. */
const rowsOn = (file: string) => (query: string) => {
  const handle = Brick.Database("handle", { tables: {}, sqlite: file });
  return Effect.runPromise(
    Effect.gen(function* () {
      const db: any = yield* handle.Database;
      return (yield* db.all(sql.raw(query))) as Record<string, any>[];
    }).pipe(Effect.provide(handle.layer)) as Effect.Effect<
      Record<string, any>[]
    >,
  );
};

/** One process: the engine over the database, with the workflows' layers on top, built and torn down on demand. */
function process_(
  database: ReturnType<typeof newDatabase>["database"],
  ...workflows: Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>[]
) {
  const engine = workflowEngine(database);
  return Layer.mergeAll(
    engine,
    ...workflows.map((workflow) => Layer.provide(workflow, engine)),
  );
}

const Order = Workflow.make("Order", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
});

describe("workflowEngine", () => {
  it("does not run a turn for every 10 seconds that a test moves its TestClock", async () => {
    const engine = process_(
      newDatabase().database,
      Order.toLayer(() => Effect.succeed("done")),
    );
    const sleeps = await Effect.runPromise(
      TestClock.testClockWith((clock) =>
        // Long enough for the engine to reach the pause of its loops.
        Effect.promise(() => Bun.sleep(50)).pipe(
          Effect.andThen(Effect.sync(() => clock.stateUnsafe().sleeps)),
        ),
      ).pipe(Effect.provide(Layer.provideMerge(engine, TestClock.layer()))),
    );
    expect(sleeps).toEqual([]);
  });

  it("resumes a short durable clock with the time that was left after a restart", async () => {
    const { file } = newDatabase();
    const Cooldown = Workflow.make("Cooldown", {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
    // Under the 60 s default threshold, so this sleeps in memory.
    const handler = () =>
      DurableClock.sleep({ name: "cool", duration: "1500 millis" }).pipe(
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
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      await second.dispose();
    }
  });

  it("writes the end of a run again when the write failed, and meanwhile keeps the lease", async () => {
    const { database, file } = newDatabase();
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const run = rowsOn(file);
    const engine = workflowEngine(database, {
      leaseMs: 400,
      retention: false,
    });
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        engine,
        Layer.provide(
          Order.toLayer(() => Effect.succeed("ok")),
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
});

describe("workflowEngine on SQLite", () => {
  const file = join(dir, "suite.sqlite");
  const database = () => Brick.Database("main", { tables: {}, sqlite: file });
  let names = 0;
  workflowEngineSuite({
    database,
    name: () => `Suite${++names}`,
    rows: rowsOn(file),
  });
});
