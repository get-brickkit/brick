import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import * as Brick from "../../core/src";
import {
  WorkflowRunSource,
  type WorkflowRuns,
} from "../../core/src/workflow-runs";
import {
  Activity,
  DurableClock,
  DurableDeferred,
  Workflow,
  WorkflowEngine,
  workflowEngine,
} from "../src";

const dir = mkdtempSync(join(tmpdir(), "brick-workflow-runs-"));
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
    // No success schema: the activity's value is not saved, so it shows none.
    yield* Activity.make({ name: "charge", execute: Effect.succeed(42) });
    return [reserved, "charged"];
  });

const database = () =>
  Brick.Database("main", {
    tables: {},
    sqlite: join(dir, `db-${++files}.sqlite`),
  });

const layer = () => {
  const engine = workflowEngine(database());
  return Layer.mergeAll(engine, Layer.provide(Order.toLayer(handler), engine));
};

/** A runtime over `build`'s workflows, and the runs reader over its state. */
async function open(
  workflows: Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>,
) {
  const engine = workflowEngine(database());
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      engine,
      Layer.provide(workflows, engine),
    ) as Layer.Layer<any>,
  );
  // The engine's layer provides the reader of its runs too, though its type says only the engine.
  const source = await runtime.runPromise(
    Effect.service(WorkflowRunSource) as Effect.Effect<
      WorkflowRunSource["Service"]
    >,
  );
  const runs: WorkflowRuns = {
    list: (options) => runtime.runPromise(source.list(options)),
    get: (id) => runtime.runPromise(source.get(id)),
  };
  return { runtime, runs };
}

describe("workflowRuns", () => {
  it("is undefined for an app without an engine, and there for one with", async () => {
    const without = Brick.App({ services: [], requestLogging: false });
    expect(await without.workflowRuns()).toBeUndefined();
    await without.stop();
    const app = Brick.App({
      services: [],
      requestLogging: false,
      layer: layer(),
    });
    const runs = await app.workflowRuns();
    expect(await runs!.list()).toEqual({
      runs: [],
      workflows: [],
      cursor: null,
    });
    expect(await runs!.get("nope")).toBeUndefined();
    await app.stop();
  });

  it("lists runs newest first, filtered and paged", async () => {
    const { runtime, runs } = await open(Order.toLayer(handler));
    try {
      await runtime.runPromise(Order.execute({ id: "a" }));
      await Bun.sleep(5);
      await runtime.runPromise(Effect.exit(Order.execute({ id: "bad" })));
      await Bun.sleep(5);
      await runtime.runPromise(Order.execute({ id: "c" }));

      const all = await runs.list();
      expect(all.runs.map((run) => [run.workflow, run.status])).toEqual([
        ["Order", "completed"],
        ["Order", "failed"],
        ["Order", "completed"],
      ]);
      expect(all.workflows).toEqual(["Order"]);
      expect(all.cursor).toBeNull();
      const failed = all.runs[1]!;
      expect(failed.error).toEqual({
        name: "Error",
        message: expect.stringContaining("out of stock"),
      });
      expect(all.runs[0]!.completedAt).toBeGreaterThanOrEqual(
        all.runs[0]!.startedAt,
      );

      expect(
        (await runs.list({ status: "failed" })).runs.map((run) => run.id),
      ).toEqual([failed.id]);
      expect((await runs.list({ status: "running" })).runs).toEqual([]);
      // A workflow filter narrows the runs, not the choices of workflow.
      const other = await runs.list({ workflow: "Other" });
      expect(other.runs).toEqual([]);
      expect(other.workflows).toEqual(["Order"]);

      const first = await runs.list({ limit: 2 });
      expect(first.runs.map((run) => run.id)).toEqual(
        all.runs.slice(0, 2).map((run) => run.id),
      );
      const second = await runs.list({ limit: 2, cursor: first.cursor! });
      expect(second.runs.map((run) => run.id)).toEqual([all.runs[2]!.id]);
      expect(second.cursor).toBeNull();
      // A status filter pages the matching runs, not the runs before it.
      const done = await runs.list({ status: "completed", limit: 1 });
      expect(done.runs.map((run) => run.id)).toEqual([all.runs[0]!.id]);
      expect(
        (
          await runs.list({
            status: "completed",
            limit: 1,
            cursor: done.cursor!,
          })
        ).runs.map((run) => run.id),
      ).toEqual([all.runs[2]!.id]);
    } finally {
      await runtime.dispose();
    }
  });

  it("shows a run with its payload, result and activity attempts", async () => {
    const { runtime, runs } = await open(Order.toLayer(handler));
    try {
      const before = Date.now();
      await runtime.runPromise(Order.execute({ id: "good" }));
      await runtime.runPromise(Effect.exit(Order.execute({ id: "bad" })));
      const [bad, good] = (await runs.list()).runs;

      const run = (await runs.get(good!.id))!;
      expect(run).toMatchObject({
        workflow: "Order",
        status: "completed",
        payload: { id: "good" },
        result: ["reserved good", "charged"],
        deferreds: [],
        clocks: [],
      });
      expect(run.startedAt).toBeGreaterThanOrEqual(before);
      expect(run.completedAt).toBeGreaterThanOrEqual(run.startedAt);
      expect(
        run.activities.map(({ name, attempt, status, result }) => ({
          name,
          attempt,
          status,
          result,
        })),
      ).toEqual([
        {
          name: "reserve",
          attempt: 1,
          status: "completed",
          result: "reserved good",
        },
        { name: "charge", attempt: 1, status: "completed", result: undefined },
      ]);
      // Each attempt runs inside the run, one after another.
      let previous = run.startedAt;
      for (const item of run.activities) {
        expect(item.startedAt).toBeGreaterThanOrEqual(previous);
        expect(item.completedAt).toBeGreaterThanOrEqual(item.startedAt);
        previous = item.completedAt;
      }
      expect(previous).toBeLessThanOrEqual(run.completedAt!);

      const failed = (await runs.get(bad!.id))!;
      expect(failed).toMatchObject({
        status: "failed",
        error: { message: expect.stringContaining("out of stock") },
      });
      expect(failed).not.toHaveProperty("result");
      expect(failed.activities.map((item) => item.name)).toEqual(["reserve"]);
      expect(await runs.get("nope")).toBeUndefined();
    } finally {
      await runtime.dispose();
    }
  });

  it("shows a workflow whose name has a slash", async () => {
    const Ship = Workflow.make("orders/ship", {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
    const { runtime, runs } = await open(
      Ship.toLayer((payload: { id: string }) =>
        Activity.make({
          name: "pack/box",
          success: Schema.String,
          execute: Effect.succeed(payload.id),
        }),
      ),
    );
    try {
      await runtime.runPromise(Ship.execute({ id: "a" }));
      const listed = await runs.list({ workflow: "orders/ship" });
      expect(listed.runs.map((run) => run.workflow)).toEqual(["orders/ship"]);
      const run = (await runs.get(listed.runs[0]!.id))!;
      expect(
        run.activities.map(({ name, attempt }) => [name, attempt]),
      ).toEqual([["pack/box", 1]]);
    } finally {
      await runtime.dispose();
    }
  });

  it("shows a run whose handler died as failed, with its message", async () => {
    const Crash = Workflow.make("Crash", {
      payload: { id: Schema.String },
      idempotencyKey: ({ id }) => id,
    });
    const { runtime, runs } = await open(
      Crash.toLayer(() => Effect.die(new Error("charge declined"))),
    );
    try {
      await runtime.runPromise(Effect.exit(Crash.execute({ id: "a" })));
      const [run] = (await runs.list({ status: "failed" })).runs;
      expect(run).toMatchObject({
        workflow: "Crash",
        status: "failed",
        error: { message: "charge declined" },
      });
      expect((await runs.get(run!.id))!.error!.stack).toContain(
        "charge declined",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("shows a run that waits: its deferreds that are done and its clock's wake time", async () => {
    const Approval = DurableDeferred.make("approval", {
      success: Schema.String,
    });
    const Review = Workflow.make("Review", {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
    const Nap = Workflow.make("Nap", {
      payload: { id: Schema.String },
      idempotencyKey: ({ id }) => id,
    });
    const { runtime, runs } = await open(
      Layer.mergeAll(
        Review.toLayer(() => DurableDeferred.await(Approval)),
        Nap.toLayer(() =>
          DurableClock.sleep({
            name: "cooldown",
            duration: "10 minutes",
          }),
        ),
      ),
    );
    try {
      const before = Date.now();
      const reviewId = await runtime.runPromise(
        Review.executionId({ id: "r" }),
      );
      await runtime.runPromise(Review.execute({ id: "r" }, { discard: true }));
      await runtime.runPromise(Nap.execute({ id: "n" }, { discard: true }));

      const waitFor = async <A>(read: () => Promise<A | undefined>) => {
        for (let i = 0; i < 200; i++) {
          const found = await read();
          if (found !== undefined) return found;
          await Bun.sleep(10);
        }
        throw new Error("the run never got there");
      };
      const napping = await waitFor(async () => {
        const [run] = (await runs.list({ workflow: "Nap" })).runs;
        const detail = run && (await runs.get(run.id));
        return detail?.clocks.length ? detail : undefined;
      });
      expect(napping.status).toBe("running");
      expect(napping).not.toHaveProperty("completedAt");
      expect(napping.clocks).toHaveLength(1);
      expect(napping.clocks[0]!.wakeAt).toBeGreaterThanOrEqual(
        before + 600_000,
      );

      await runtime.runPromise(
        DurableDeferred.succeed(Approval, {
          token: DurableDeferred.tokenFromExecutionId(Approval, {
            workflow: Review,
            executionId: reviewId,
          }),
          value: "approved",
        }),
      );
      const reviewed = await waitFor(async () => {
        const detail = await runs.get(reviewId);
        return detail?.status === "completed" ? detail : undefined;
      });
      expect(reviewed.result).toBe("approved");
      expect(reviewed.deferreds).toMatchObject([
        { name: "approval", status: "completed", result: "approved" },
      ]);
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps attempt times inside the run when the wall clock is ahead of the monotonic one", async () => {
    const real = Date.now.bind(Date);
    // A machine that slept: the wall clock moved on, performance.now() did not.
    const clock = spyOn(Date, "now").mockImplementation(() => real() + 60_000);
    const Single = Workflow.make("Single", {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
    const { runtime, runs } = await open(
      Single.toLayer((payload: { id: string }) =>
        Activity.make({
          name: "step",
          success: Schema.String,
          execute: Effect.succeed(payload.id),
        }),
      ),
    );
    try {
      await runtime.runPromise(Single.execute({ id: "a" }));
      const [summary] = (await runs.list()).runs;
      const run = (await runs.get(summary!.id))!;
      expect(run.activities).toHaveLength(1);
      const [item] = run.activities;
      expect(item!.startedAt).toBeGreaterThanOrEqual(run.startedAt);
      expect(item!.completedAt).toBeLessThanOrEqual(run.completedAt!);
    } finally {
      clock.mockRestore();
      await runtime.dispose();
    }
  });
});

it("does not show the text of a schema's error, which may hold the value", async () => {
  const value = "customer-key-123456";
  const Told = Schema.String.check(
    Schema.makeFilter((text: string) => `custom says ${text}`),
  );
  class Made extends Schema.Class<Made>("Made")({ told: Told }) {}
  const flow = Workflow.make("Refused", {
    payload: { made: Schema.Boolean },
    idempotencyKey: ({ made }) => String(made),
  });
  const log = spyOn(console, "error").mockImplementation(() => {});
  const { runtime, runs } = await open(
    flow.toLayer(({ made }) =>
      made
        ? Effect.sync(() => void new Made({ told: value }))
        : Effect.orDie(Schema.decodeUnknownEffect(Told)(value)).pipe(
            Effect.asVoid,
          ),
    ),
  );
  try {
    for (const made of [true, false])
      await runtime.runPromiseExit(flow.execute({ made }));
    const page = await runs.list();
    expect(page.runs).toHaveLength(2);
    const details = await Promise.all(page.runs.map(({ id }) => runs.get(id)));
    const text = JSON.stringify([page, details]);
    expect(text).toContain("A schema refused a value");
    expect(text).toContain("Schema validation failed");
    expect(text).not.toContain(value);
  } finally {
    await runtime.dispose();
    log.mockRestore();
  }
});
