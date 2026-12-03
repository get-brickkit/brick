import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import {
  Activity,
  Workflow,
  WorkflowEngine,
  brick,
  defineDatabase,
  workflowEngine,
} from "../src";
import { workflowWorld } from "../src/workflow-world";
import { WorkflowState } from "../src/workflows";

const dir = mkdtempSync(join(tmpdir(), "brick-workflow-world-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;

const Order = Workflow.make("Order", {
  payload: { id: Schema.String },
  success: Schema.Array(Schema.String),
  error: Schema.String,
  idempotencyKey: ({ id }) => id,
});

const handler = (payload: { id: string }) =>
  Effect.gen(function* () {
    const reserved = yield* Activity.make({
      name: "reserve",
      success: Schema.String,
      execute: Effect.succeed(`reserved ${payload.id}`),
    });
    if (payload.id === "bad") return yield* Effect.fail("out of stock");
    yield* Activity.make({ name: "charge", execute: Effect.void });
    return [reserved, "charged"];
  });

const layer = () => {
  const database = defineDatabase({
    tables: {},
    sqlite: join(dir, `db-${++files}.sqlite`),
  });
  const engine = workflowEngine(database);
  return Layer.mergeAll(engine, Layer.provide(Order.toLayer(handler), engine));
};

describe("workflowWorld", () => {
  it("is undefined for an app without an engine, and there for one with", async () => {
    const without = brick({ services: [], requestLogging: false });
    expect(await without.workflowWorld()).toBeUndefined();
    await without.stop();
    const app = brick({ services: [], requestLogging: false, layer: layer() });
    const world = await app.workflowWorld();
    expect(await world!.runs.list()).toEqual({
      data: [],
      cursor: null,
      hasMore: false,
    });
    await app.stop();
  });

  it("lists runs, and shows one with its steps and events", async () => {
    const runtime = ManagedRuntime.make(layer());
    try {
      const before = Date.now();
      await runtime.runPromise(Order.execute({ id: "good" }));
      await runtime.runPromise(Effect.exit(Order.execute({ id: "bad" })));
      // The engine's layer provides the state too, though its type says only the engine.
      const state = await runtime.runPromise(
        Effect.gen(function* () {
          return yield* WorkflowState;
        }) as Effect.Effect<WorkflowState["Service"]>,
      );
      const world = workflowWorld(state, (effect) =>
        runtime.runPromise(effect),
      );

      const listed = await world.runs.list({
        pagination: { sortOrder: "asc" },
      });
      expect(listed.data.map((run) => [run.workflowName, run.status])).toEqual([
        ["workflow//effect//Order", "completed"],
        ["workflow//effect//Order", "failed"],
      ]);
      // The inspector shows `?` for a name that is not `workflow//<module>//<name>`.
      expect(listed.data[0]!.workflowName.split("//")).toEqual([
        "workflow",
        "effect",
        "Order",
      ]);
      expect(
        (await world.runs.list({ workflowName: "workflow//effect//Order" }))
          .data,
      ).toHaveLength(2);
      expect(await world.runs.list({ status: "failed" })).toMatchObject({
        data: [{ status: "failed" }],
      });
      expect((await world.runs.list({ workflowName: "Other" })).data).toEqual(
        [],
      );
      const page = await world.runs.list({
        pagination: { limit: 1, sortOrder: "asc" },
      });
      expect(page.hasMore).toBe(true);
      expect(
        (await world.runs.list({ pagination: { cursor: page.cursor! } })).data,
      ).toHaveLength(1);
      // Without data the list leaves out what a run took and gave.
      expect(
        (await world.runs.list({ resolveData: "none" })).data[0],
      ).not.toHaveProperty("input");

      const good = listed.data[0]!;
      const run = await world.runs.get(good.runId);
      expect(run).toMatchObject({
        status: "completed",
        input: { id: "good" },
        // An array reaches the page in the flat form it reads.
        output: expect.any(Array),
      });
      expect(run.startedAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(run.completedAt!.getTime()).toBeGreaterThanOrEqual(
        run.startedAt.getTime(),
      );

      const events = await world.events.list({
        runId: good.runId,
        pagination: { sortOrder: "asc" },
      });
      expect(events.data.map((event) => event.eventType)).toEqual([
        "run_created",
        "run_started",
        "step_created",
        "step_started",
        "step_completed",
        "step_created",
        "step_started",
        "step_completed",
        "run_completed",
      ]);
      const step = events.data.find(
        (event) => event.eventType === "step_created",
      )!;
      expect(step.correlationId).toBe("reserve:1");
      expect(
        await world.steps.get(good.runId, step.correlationId!),
      ).toMatchObject({
        stepName: "reserve",
        status: "completed",
        attempt: 1,
        output: "reserved good",
      });
      expect((await world.events.get(good.runId, step.eventId)).eventType).toBe(
        "step_created",
      );
      expect(
        (
          await world.events.listByCorrelationId({
            correlationId: "reserve:1",
            runId: good.runId,
            pagination: { sortOrder: "asc" },
          })
        ).data,
      ).toHaveLength(3);

      const bad = listed.data[1]!;
      expect(await world.runs.get(bad.runId)).toMatchObject({
        status: "failed",
        error: { message: expect.stringContaining("out of stock") },
      });
      expect(
        (
          await world.events.list({
            runId: bad.runId,
            pagination: { sortOrder: "desc" },
          })
        ).data[0]!.eventType,
      ).toBe("run_failed");

      await expect(world.runs.get("nope")).rejects.toThrow(
        'No workflow run "nope"',
      );
      expect(await world.hooks.list()).toMatchObject({ data: [] });
      expect(await world.streams.list(good.runId)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  /** One run of `workflow` (a single activity, `step`) per id, and the world over its state, with the rows it reads counted. */
  async function seeded(workflow: typeof Order, ids: string[]) {
    const database = defineDatabase({
      tables: {},
      sqlite: join(dir, `db-${++files}.sqlite`),
    });
    const engine = workflowEngine(database);
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        engine,
        Layer.provide(
          (workflow as any).toLayer((payload: { id: string }) =>
            Activity.make({
              name: "step",
              success: Schema.String,
              execute: Effect.succeed(payload.id),
            }),
          ) as Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>,
          engine,
        ),
      ),
    );
    for (const id of ids)
      await runtime.runPromise(workflow.execute({ id }) as Effect.Effect<any>);
    const state = await runtime.runPromise(
      Effect.gen(function* () {
        return yield* WorkflowState;
      }) as Effect.Effect<WorkflowState["Service"]>,
    );
    const read = { rows: 0 };
    const counting: WorkflowState["Service"] = {
      ...state,
      list: (prefix) =>
        Effect.tap(state.list(prefix), (rows) =>
          Effect.sync(() => void (read.rows += rows.length)),
        ),
    };
    return {
      runtime,
      read,
      world: workflowWorld(counting, (effect) => runtime.runPromise(effect)),
    };
  }
  const Step = Workflow.make("Order", {
    payload: { id: Schema.String },
    success: Schema.String,
    idempotencyKey: ({ id }) => id,
  }) as unknown as typeof Order;

  it("reads the store in proportion to its runs when it lists events by correlation id", async () => {
    const rowsRead = async (runs: number) => {
      const { runtime, read, world } = await seeded(
        Step,
        Array.from({ length: runs }, (_, i) => `r${i}`),
      );
      try {
        const found = await world.events.listByCorrelationId({
          correlationId: "step:1",
          pagination: { limit: 1000 },
        });
        expect(found.data).toHaveLength(3 * runs);
        return read.rows;
      } finally {
        await runtime.dispose();
      }
    };
    const small = await rowsRead(10);
    const large = await rowsRead(40);
    // Four times the runs: linear reads grow about fourfold, quadratic ones sixteenfold.
    expect(large).toBeLessThan(small * 6);
  });

  it("shows a workflow whose name has a slash", async () => {
    const Ship = Workflow.make("orders/ship", {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    }) as unknown as typeof Order;
    const { runtime, world } = await seeded(Ship, ["a"]);
    try {
      const listed = (
        await world.runs.list({ workflowName: "workflow//effect//orders/ship" })
      ).data;
      expect(listed.map((run) => run.workflowName)).toEqual([
        "workflow//effect//orders/ship",
      ]);
      const events = await world.events.list({ runId: listed[0]!.runId });
      expect(events.data.map((event) => event.eventType)).toContain(
        "step_completed",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("shows a run whose handler died as failed, with its message", async () => {
    const Crash = Workflow.make("Crash", {
      payload: { id: Schema.String },
      idempotencyKey: ({ id }) => id,
    });
    const database = defineDatabase({
      tables: {},
      sqlite: join(dir, `db-${++files}.sqlite`),
    });
    const engine = workflowEngine(database);
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        engine,
        Layer.provide(
          Crash.toLayer(() => Effect.die(new Error("charge declined"))),
          engine,
        ),
      ),
    );
    try {
      await runtime.runPromise(Effect.exit(Crash.execute({ id: "a" })));
      const state = await runtime.runPromise(
        Effect.gen(function* () {
          return yield* WorkflowState;
        }) as Effect.Effect<WorkflowState["Service"]>,
      );
      const world = workflowWorld(state, (effect) =>
        runtime.runPromise(effect),
      );
      const [run] = (await world.runs.list({ status: "failed" })).data;
      expect(run).toMatchObject({
        workflowName: "workflow//effect//Crash",
        status: "failed",
        error: { message: "charge declined" },
      });
      const events = await world.events.list({ runId: run!.runId });
      expect(events.data.map((event) => event.eventType)).toContain(
        "run_failed",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps step times inside the run when the wall clock is ahead of the monotonic one", async () => {
    const real = Date.now.bind(Date);
    // A machine that slept: the wall clock moved on, performance.now() did not.
    const clock = spyOn(Date, "now").mockImplementation(() => real() + 60_000);
    const { runtime, world } = await seeded(Step, ["a"]);
    try {
      const [run] = (await world.runs.list()).data;
      const events = await world.events.list({ runId: run!.runId });
      expect(events.data.length).toBeGreaterThan(2);
      for (const { createdAt } of events.data) {
        expect(createdAt.getTime()).toBeGreaterThanOrEqual(
          run!.startedAt!.getTime(),
        );
        expect(createdAt.getTime()).toBeLessThanOrEqual(
          run!.completedAt!.getTime(),
        );
      }
    } finally {
      clock.mockRestore();
      await runtime.dispose();
    }
  });
});
