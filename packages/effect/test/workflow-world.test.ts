import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import {
  Activity,
  Workflow,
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
        ["Order", "completed"],
        ["Order", "failed"],
      ]);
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
});
