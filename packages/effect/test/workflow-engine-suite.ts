import { describe, expect, it } from "bun:test";
import { Effect, Exit, Layer, ManagedRuntime, Option, Schema } from "effect";
import {
  Activity,
  Workflow,
  WorkflowEngine,
  workflowEngine,
  type AnyDatabaseHandle,
  type WorkflowEngineOptions,
} from "../src";

const DAY = 86_400_000;

/** What one engine's tests need of a database: a fresh handle on it, and its rows. */
export interface Env {
  /** A handle on the one shared database, as a new process would open it. */
  readonly database: () => AnyDatabaseHandle;
  /** Runs a query on the shared database and returns its rows. */
  readonly rows: (query: string) => Promise<Record<string, any>[]>;
  /** A workflow name no other test has used, so one test never replays another's runs. */
  readonly name: () => string;
}

const waitFor = async (condition: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out");
};

/**
 * The workflow engine's tests that hold on any database: a failed state,
 * retention, run ownership and upgrading a table an older version made. SQLite
 * and Postgres each run them, with their own `Env`.
 */
export function workflowEngineSuite(
  env: Env,
  suite: typeof describe = describe,
) {
  /** One process: an engine on its own handle, and the workflows' layers on it. */
  const process_ = (
    options: WorkflowEngineOptions,
    ...workflows: Layer.Layer<never, never, WorkflowEngine.WorkflowEngine>[]
  ) => {
    const engine = workflowEngine(env.database(), options);
    return ManagedRuntime.make(
      Layer.mergeAll(
        engine,
        ...workflows.map((workflow) => Layer.provide(workflow, engine)),
      ),
    );
  };
  const make = () =>
    Workflow.make(env.name(), {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
  type Order = ReturnType<typeof make>;
  const idOf = (order: Order, id: string) =>
    Effect.runPromise(order.executionId({ id }));
  const runRows = (order: Order, executionId?: string) =>
    env.rows(
      `select key, status, owner, lease_until, finished_at, value from brick_workflow_state where key like 'execution/${order._tag}/${executionId ?? ""}%' order by key`,
    );
  const stateRows = (executionId: string) =>
    env.rows(
      `select key from brick_workflow_state where run_id = '${executionId}'`,
    );
  // Large enough that a lease never runs out by itself in a test.
  const slow = { retention: false } as const;
  suite("workflowEngine state, ownership and retention", () => {
    it("records a run whose handler fails as failed, with its cause, and does not replay it", async () => {
      const order = make();
      let calls = 0;
      const handler = () =>
        Effect.gen(function* () {
          yield* Activity.make({
            name: "work",
            execute: Effect.sync(() => void calls++),
          });
          return yield* Effect.die(new Error("charge declined"));
        });
      const first = process_(slow, order.toLayer(handler as any));
      const exit = await first.runPromise(
        Effect.exit(order.execute({ id: "f1" })),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const executionId = await idOf(order, "f1");

      const [row] = await runRows(order, executionId);
      expect(row).toMatchObject({ status: "failed", owner: null });
      expect(Number(row!.finished_at)).toBeGreaterThan(0);
      expect(JSON.parse(row!.value)).toMatchObject({
        done: true,
        failed: true,
        error: expect.stringContaining("charge declined"),
      });
      await first.dispose();

      // A new process polls the failure, and does not run the workflow again.
      const second = process_(slow, order.toLayer(handler as any));
      const polled = await second.runPromise(
        Effect.sleep(50).pipe(Effect.andThen(order.poll(executionId))),
      );
      expect(Option.isSome(polled)).toBe(true);
      expect(Option.getOrThrow(polled)).toMatchObject({
        _tag: "Complete",
        exit: { _tag: "Failure" },
      });
      expect(calls).toBe(1);
      await second.dispose();
    });

    it("records a run whose activity retries are used up as failed", async () => {
      const order = make();
      let attempts = 0;
      const handler = () =>
        Activity.make({
          name: "send",
          execute: Effect.suspend(() => {
            attempts++;
            return Effect.fail("smtp down");
          }),
          error: Schema.String,
        }).pipe(Activity.retry({ times: 2 }), Effect.as("sent"));
      const runtime = process_(slow, order.toLayer(handler as any));
      const exit = await runtime.runPromise(
        Effect.exit(order.execute({ id: "r1" })),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const [row] = await runRows(order);
      expect(attempts).toBe(3);
      expect(row).toMatchObject({ status: "failed" });
      expect(JSON.parse(row!.value).error).toContain("smtp down");
      await runtime.dispose();
    });

    it("ends a run that succeeds as done", async () => {
      const order = make();
      const runtime = process_(
        slow,
        order.toLayer((() => Effect.succeed("fine")) as any),
      );
      expect(await runtime.runPromise(order.execute({ id: "d1" }))).toBe(
        "fine",
      );
      expect((await runRows(order))[0]).toMatchObject({
        status: "done",
        owner: null,
        lease_until: null,
      });
      await runtime.dispose();
    });

    it("deletes finished runs past their retention, with their rows, and nothing else", async () => {
      const order = make();
      let blocked = true;
      const handler = (payload: { id: string }) =>
        Effect.gen(function* () {
          yield* Activity.make({ name: "step", execute: Effect.void });
          if (payload.id.startsWith("fail"))
            return yield* Effect.die(new Error("no"));
          if (payload.id === "running")
            yield* Activity.make({
              name: "stuck",
              execute: Effect.suspend(() =>
                blocked ? Effect.never : Effect.void,
              ),
            });
          return payload.id;
        });
      const first = process_(slow, order.toLayer(handler as any));
      const ids = ["done-old", "done-new", "fail-old", "fail-mid", "fail-new"];
      for (const id of ids)
        await first.runPromise(Effect.exit(order.execute({ id })));
      await first.runPromise(
        order.execute({ id: "running" }, { discard: true }),
      );
      const ageOf = async (id: string, days: number) => {
        const executionId = await idOf(order, id);
        await env.rows(
          `update brick_workflow_state set finished_at = ${Date.now() - days * DAY} where key = 'execution/${order._tag}/${executionId}' returning key`,
        );
        return executionId;
      };
      // Done runs go after 7 days and failed ones after 30.
      const oldDone = await ageOf("done-old", 8);
      const newDone = await ageOf("done-new", 6);
      const oldFailed = await ageOf("fail-old", 31);
      const midFailed = await ageOf("fail-mid", 8);
      const newFailed = await ageOf("fail-new", 1);
      const running = await idOf(order, "running");
      await env.rows(
        `update brick_workflow_state set value = value where key = 'execution/${order._tag}/${running}' returning key`,
      );
      expect((await stateRows(oldDone)).length).toBeGreaterThan(1);
      await first.dispose();

      // A process whose sweep runs now, with the defaults.
      const second = process_({}, order.toLayer(handler as any));
      await second.runPromise(Effect.void);
      await waitFor(async () => (await stateRows(oldDone)).length === 0);
      await waitFor(async () => (await stateRows(oldFailed)).length === 0);
      for (const kept of [newDone, midFailed, newFailed, running])
        expect((await stateRows(kept)).length).toBeGreaterThan(0);
      expect((await runRows(order)).map((row) => row.status).sort()).toEqual([
        "done",
        "failed",
        "failed",
        "running",
      ]);
      await second.dispose();
      blocked = false;
    });

    it("keeps finished runs when retention is off, and takes the days it is given", async () => {
      const order = make();
      const handler = (payload: { id: string }) => Effect.succeed(payload.id);
      const first = process_(slow, order.toLayer(handler as any));
      await first.runPromise(order.execute({ id: "a" }));
      await first.runPromise(order.execute({ id: "b" }));
      const idA = await idOf(order, "a");
      const idB = await idOf(order, "b");
      await env.rows(
        `update brick_workflow_state set finished_at = ${Date.now() - 2 * DAY} where key = 'execution/${order._tag}/${idA}' returning key`,
      );
      await first.dispose();

      const off = process_({ retention: false }, order.toLayer(handler as any));
      await off.runPromise(Effect.sleep(100));
      expect((await stateRows(idA)).length).toBeGreaterThan(0);
      await off.dispose();

      const short = process_(
        { retention: { doneDays: 1 } },
        order.toLayer(handler as any),
      );
      await short.runPromise(Effect.void);
      await waitFor(async () => (await stateRows(idA)).length === 0);
      expect((await stateRows(idB)).length).toBeGreaterThan(0);
      await short.dispose();
    });

    it("upgrades a table an older version made: adds the columns, fills them in, and replays what was running", async () => {
      const order = make();
      const key = (id: string) => `execution/${order._tag}/${id}`;
      const legacy = `{"_tag":"Complete","exit":{"_tag":"Success","value":"ok"}}`;
      const legacyFailure = `{"_tag":"Complete","exit":{"_tag":"Failure","cause":[]}}`;
      const finished = (result: string) =>
        JSON.stringify({
          payload: { id: "x" },
          done: true,
          result,
          startedAt: 1,
          completedAt: Date.now() - 3 * DAY,
        });
      const running = await idOf(order, "was-running");
      // The table as an older version made it: a key and a value.
      await env.rows(`drop table if exists brick_workflow_state`);
      await env.rows(
        `create table brick_workflow_state (key text primary key, value text not null)`,
      );
      const insert = (k: string, v: string) =>
        env.rows(
          `insert into brick_workflow_state (key, value) values ('${k}', '${v.replaceAll("'", "''")}') returning key`,
        );
      await insert(key("old-done"), finished(legacy));
      await insert(key("old-failed"), finished(legacyFailure));
      await insert("activity/old-done/step/1", legacy);
      await insert(
        key(running),
        JSON.stringify({ payload: { id: "was-running" }, done: false }),
      );

      const runtime = process_(
        slow,
        order.toLayer((() => Effect.succeed("replayed")) as any),
      );
      await runtime.runPromise(Effect.void);
      await waitFor(
        async () => (await runRows(order, running))[0]?.status === "done",
      );
      const columns = await env.rows(
        `select key, run_id, status from brick_workflow_state where key like '%${order._tag}%' or key like 'activity/old-done/%' order by key`,
      );
      expect(
        Object.fromEntries(columns.map((c) => [c.key, [c.run_id, c.status]])),
      ).toEqual({
        [key("old-done")]: ["old-done", "done"],
        [key("old-failed")]: ["old-failed", "failed"],
        [key(running)]: [running, "done"],
        "activity/old-done/step/1": ["old-done", null],
      });
      // The old run's time of ending was kept, so retention counts from it.
      expect(
        Number((await runRows(order, "old-done"))[0]!.finished_at),
      ).toBeLessThan(Date.now() - 2 * DAY);
      await runtime.dispose();
    });
  });
}
