import { describe, expect, it, spyOn } from "bun:test";
import { Effect, Exit, Layer, ManagedRuntime, Option, Schema } from "effect";
import * as Brick from "../src";
import { waitFor } from "./events-helpers";

const DAY = 86_400_000;

/** What one engine's tests need of a database: a fresh handle on it, and its rows. */
export interface Env {
  /** A handle on the one shared database, as a new process would open it. */
  readonly database: () => Brick.AnyDatabaseHandle;
  /** Runs a query on the shared database and returns its rows. */
  readonly rows: (query: string) => Promise<Record<string, any>[]>;
  /** A workflow name no other test has used, so one test never replays another's runs. */
  readonly name: () => string;
  /**
   * A handle and rows on a table nobody else uses, for a test that drops and
   * rebuilds the state table. Without it, the shared database is already private.
   */
  readonly isolated?: () => Promise<Pick<Env, "database" | "rows">>;
}

/**
 * The workflow engine's tests that hold on any database: results and restarts,
 * a failed state, retention, run ownership and upgrading a table an older
 * version made. SQLite
 * and Postgres each run them, with their own `Env`.
 */
export function workflowEngineSuite(env: Env) {
  /** One process: an engine on its own handle, and the workflows' layers on it. */
  const processOn = (
    database: () => Brick.AnyDatabaseHandle,
    options: Brick.WorkflowEngineOptions,
    ...workflows: Layer.Layer<
      never,
      never,
      Brick.WorkflowEngine.WorkflowEngine
    >[]
  ) => {
    const engine = Brick.workflowEngine(database(), options);
    return ManagedRuntime.make(
      Layer.mergeAll(
        engine,
        ...workflows.map((workflow) => Layer.provide(workflow, engine)),
      ),
    );
  };
  const process_ = (
    options: Brick.WorkflowEngineOptions,
    ...workflows: Layer.Layer<
      never,
      never,
      Brick.WorkflowEngine.WorkflowEngine
    >[]
  ) => processOn(env.database, options, ...workflows);
  const make = () =>
    Brick.Workflow.make(env.name(), {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
  type Order = ReturnType<typeof make>;
  const idOf = (order: Order, id: string) =>
    Effect.runPromise(order.executionId({ id }));
  const runRows = (order: Order, executionId?: string, rows = env.rows) =>
    rows(
      `select key, status, owner, lease_until, finished_at, value from brick_workflow_state where key like 'execution/${order._tag}/${executionId ?? ""}%' order by key`,
    );
  const stateRows = (executionId: string) =>
    env.rows(
      `select key from brick_workflow_state where run_id = '${executionId}'`,
    );
  /** Changes a run's row as another process, or time, would. */
  const setRun = (order: Order, executionId: string, set: string) =>
    env.rows(
      `update brick_workflow_state set ${set} where key = 'execution/${order._tag}/${executionId}' returning key`,
    );
  /** What polling a run answers, `undefined` while it has no result. */
  const poll = async (
    runtime: ReturnType<typeof process_>,
    order: Order,
    executionId: string,
  ) => Option.getOrUndefined(await runtime.runPromise(order.poll(executionId)));
  // Large enough that a lease never runs out by itself in a test.
  const slow = { leaseMs: 600_000, retention: false } as const;
  // A lease of 400 ms, renewed and checked every 133.
  const fast = { leaseMs: 400, retention: false } as const;

  describe("workflowEngine results and restarts", () => {
    it("runs a workflow with activities to its result, once however many times it is started", async () => {
      const order = make();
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
      const runtime = process_({}, order.toLayer(handler));
      const execute = order.execute({ id: "o1" });
      expect(await runtime.runPromise(Effect.all([execute, execute]))).toEqual([
        "reserved o1, charged",
        "reserved o1, charged",
      ]);
      expect(calls).toEqual(["reserve"]);
      expect(await poll(runtime, order, await idOf(order, "o1"))).toBeDefined();
      await runtime.dispose();
    });

    it("keeps an activity's result across a restart, and finishes the run", async () => {
      const order = make();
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
      const first = process_({}, order.toLayer(handler));
      await first.runPromise(order.execute({ id: "o2" }, { discard: true }));
      // Charge starts only once the reserve result is written: stopping sooner can rerun reserve.
      await waitFor(() => charging);
      await first.dispose();
      expect(calls).toEqual(["reserve"]);

      // Second process: the registration finds the unfinished run and replays it.
      crash = false;
      const executionId = await idOf(order, "o2");
      const second = process_({}, order.toLayer(handler));
      await waitFor(async () => !!(await poll(second, order, executionId)));
      expect(calls).toEqual(["reserve", "charge"]);
      expect(await poll(second, order, executionId)).toMatchObject({
        _tag: "Complete",
        exit: { _tag: "Success", value: "reserved, charged o2" },
      });
      await second.dispose();
    });

    it("does not start a finished run again after a restart, and still polls its result", async () => {
      const order = make();
      let runs = 0;
      const handler = () =>
        Brick.Activity.make({
          name: "work",
          execute: Effect.sync(() => void runs++),
        }).pipe(Effect.as("done"));
      const first = process_({}, order.toLayer(handler));
      await first.runPromise(order.execute({ id: "o3" }));
      await first.dispose();
      const second = process_({}, order.toLayer(handler));
      await second.runPromise(Effect.sleep(50));
      expect(await poll(second, order, await idOf(order, "o3"))).toMatchObject({
        _tag: "Complete",
        exit: { _tag: "Success", value: "done" },
      });
      expect(runs).toBe(1);
      await second.dispose();
    });

    it("keeps a completed durable deferred across a restart", async () => {
      const order = make();
      const Approval = Brick.DurableDeferred.make("Approval", {
        success: Schema.String,
      });
      const handler = () => Brick.DurableDeferred.await(Approval);
      const executionId = await idOf(order, "r1");
      const first = process_({}, order.toLayer(handler));
      await first.runPromise(order.execute({ id: "r1" }, { discard: true }));
      await Bun.sleep(50);
      await first.runPromise(
        Brick.DurableDeferred.succeed(Approval, {
          token: Brick.DurableDeferred.tokenFromExecutionId(Approval, {
            workflow: order,
            executionId,
          }),
          value: "approved",
        }),
      );
      await first.dispose();

      const second = process_({}, order.toLayer(handler));
      await waitFor(async () => !!(await poll(second, order, executionId)));
      expect(await poll(second, order, executionId)).toMatchObject({
        _tag: "Complete",
        exit: { _tag: "Success", value: "approved" },
      });
      await second.dispose();
    });
  });

  describe("workflowEngine state, ownership and retention", () => {
    it("records a run whose handler fails as failed, with its cause, and does not replay it", async () => {
      const order = make();
      let calls = 0;
      const handler = () =>
        Effect.gen(function* () {
          yield* Brick.Activity.make({
            name: "work",
            execute: Effect.sync(() => void calls++),
          });
          return yield* Effect.die(new Error("charge declined"));
        });
      const first = process_(slow, order.toLayer(handler));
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
      const second = process_(slow, order.toLayer(handler));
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
        Brick.Activity.make({
          name: "send",
          execute: Effect.suspend(() => {
            attempts++;
            return Effect.fail("smtp down");
          }),
          error: Schema.String,
        }).pipe(Brick.Activity.retry({ times: 2 }), Effect.as("sent"));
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
        order.toLayer(() => Effect.succeed("fine")),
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
      const handler = (payload: { id: string }) =>
        Effect.gen(function* () {
          yield* Brick.Activity.make({ name: "step", execute: Effect.void });
          if (payload.id.startsWith("fail"))
            return yield* Effect.die(new Error("no"));
          if (payload.id === "running")
            yield* Brick.Activity.make({
              name: "stuck",
              execute: Effect.never,
            });
          return payload.id;
        });
      const first = process_(slow, order.toLayer(handler));
      const ids = ["done-old", "done-new", "fail-old", "fail-mid", "fail-new"];
      for (const id of ids)
        await first.runPromise(Effect.exit(order.execute({ id })));
      await first.runPromise(
        order.execute({ id: "running" }, { discard: true }),
      );
      const ageOf = async (id: string, days: number) => {
        const executionId = await idOf(order, id);
        await setRun(
          order,
          executionId,
          `finished_at = ${Date.now() - days * DAY}`,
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
      expect((await stateRows(oldDone)).length).toBeGreaterThan(1);
      await first.dispose();

      // A process whose sweep runs now, with the defaults.
      const second = process_({ leaseMs: 600_000 }, order.toLayer(handler));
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
    });

    it("runs a payload again from the start once retention has deleted its earlier run", async () => {
      const order = make();
      let calls = 0;
      const handler = (payload: { id: string }) =>
        Brick.Activity.make({
          name: "work",
          execute: Effect.sync(() => ++calls),
          success: Schema.Number,
        }).pipe(Effect.map((n) => `${payload.id}:${n}`));
      const runtime = process_(
        { leaseMs: 600, retention: { doneDays: 1, intervalMs: 100 } },
        order.toLayer(handler),
      );
      expect(await runtime.runPromise(order.execute({ id: "again" }))).toBe(
        "again:1",
      );
      const executionId = await idOf(order, "again");
      await setRun(order, executionId, `finished_at = ${Date.now() - 2 * DAY}`);
      await waitFor(async () => (await stateRows(executionId)).length === 0);
      expect(await runtime.runPromise(order.execute({ id: "again" }))).toBe(
        "again:2",
      );
      await runtime.dispose();
    });

    it("keeps finished runs when retention is off, and takes the days it is given", async () => {
      const order = make();
      const handler = (payload: { id: string }) => Effect.succeed(payload.id);
      const first = process_(slow, order.toLayer(handler));
      await first.runPromise(order.execute({ id: "a" }));
      await first.runPromise(order.execute({ id: "b" }));
      const idA = await idOf(order, "a");
      const idB = await idOf(order, "b");
      await setRun(order, idA, `finished_at = ${Date.now() - 2 * DAY}`);
      await first.dispose();

      const off = process_(
        { leaseMs: 600_000, retention: false },
        order.toLayer(handler),
      );
      await off.runPromise(Effect.sleep(100));
      expect((await stateRows(idA)).length).toBeGreaterThan(0);
      await off.dispose();

      const short = process_(
        { leaseMs: 600_000, retention: { doneDays: 1 } },
        order.toLayer(handler),
      );
      await short.runPromise(Effect.void);
      await waitFor(async () => (await stateRows(idA)).length === 0);
      expect((await stateRows(idB)).length).toBeGreaterThan(0);
      await short.dispose();
    });

    it("lets one of two processes on one database run a workflow, and the other answer from its result", async () => {
      const order = make();
      const ran: string[] = [];
      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      const handlerOf = (who: string) => (payload: { id: string }) =>
        Effect.gen(function* () {
          yield* Brick.Activity.make({
            name: "work",
            execute: Effect.promise(async () => {
              ran.push(who);
              await gate;
            }),
          });
          return `done ${payload.id}`;
        });
      const a = process_(slow, order.toLayer(handlerOf("a")));
      const b = process_(slow, order.toLayer(handlerOf("b")));
      await a.runPromise(Effect.void);
      await b.runPromise(Effect.void);

      const fromA = a.runPromise(order.execute({ id: "w1" }));
      await waitFor(() => ran.length === 1);
      // B starts the same run: it does not run it, and answers when A has.
      const fromB = b.runPromise(order.execute({ id: "w1" }));
      await Bun.sleep(100);
      release();
      expect(await fromA).toBe("done w1");
      expect(await fromB).toBe("done w1");
      expect(ran).toEqual(["a"]);
      const [row] = await runRows(order);
      expect(row).toMatchObject({ status: "done" });
      await a.dispose();
      await b.dispose();
    });

    it("leaves a run another process holds alone, and takes it once its lease has run out", async () => {
      const order = make();
      const ran: string[] = [];
      let open = false;
      const handlerOf = (who: string) => (_payload: { id: string }) =>
        Effect.gen(function* () {
          yield* Brick.Activity.make({
            name: "first",
            execute: Effect.sync(() => void ran.push(`first@${who}`)),
          });
          yield* Brick.Activity.make({
            name: "second",
            execute: Effect.suspend(() => {
              ran.push(`second@${who}`);
              return open ? Effect.void : Effect.never;
            }),
          });
          return "finished";
        });
      const a = process_(fast, order.toLayer(handlerOf("a")));
      await a.runPromise(order.execute({ id: "t1" }, { discard: true }));
      await waitFor(() => ran.includes("second@a"));
      const executionId = await idOf(order, "t1");
      const [held] = await runRows(order, executionId);
      expect(held!.owner).not.toBeNull();
      expect(Number(held!.lease_until)).toBeGreaterThan(Date.now());
      // A is killed without letting go: its lease stays on the run for 2 s, more than B takes to start on a loaded machine plus the 300 ms it is watched for.
      await a.dispose();
      await setRun(
        order,
        executionId,
        `owner = 'dead', lease_until = ${Date.now() + 2000}`,
      );

      // B starts: it leaves the run alone while the lease holds, and takes it once it has run out.
      open = true;
      const b = process_(fast, order.toLayer(handlerOf("b")));
      await b.runPromise(Effect.sleep(300));
      expect(ran).toEqual(["first@a", "second@a"]);
      expect((await runRows(order))[0]).toMatchObject({
        status: "running",
        owner: "dead",
      });
      await waitFor(async () => (await runRows(order))[0]?.status === "done");
      // It replays: `first` is not run again, `second` is.
      expect(ran).toEqual(["first@a", "second@a", "second@b"]);
      expect(await poll(b, order, executionId)).toMatchObject({
        _tag: "Complete",
      });
      await b.dispose();
    });

    it("hands its runs over when a process stops, so another takes them at once", async () => {
      const order = make();
      let ran = 0;
      let open = false;
      const handler = () =>
        Brick.Activity.make({
          name: "wait",
          execute: Effect.suspend(() => {
            ran++;
            return open ? Effect.void : Effect.never;
          }),
        }).pipe(Effect.as("ok"));
      const a = process_(slow, order.toLayer(handler));
      await a.runPromise(order.execute({ id: "h1" }, { discard: true }));
      await waitFor(() => ran === 1);
      await a.dispose();
      expect((await runRows(order))[0]).toMatchObject({
        status: "running",
        owner: null,
      });
      open = true;
      const b = process_(slow, order.toLayer(handler));
      await b.runPromise(Effect.void);
      await waitFor(async () => (await runRows(order))[0]?.status === "done");
      expect(ran).toBe(2);
      await b.dispose();
    });

    it("wakes a suspended run when another process completes its deferred", async () => {
      const order = make();
      const Approval = Brick.DurableDeferred.make("Approval", {
        success: Schema.String,
      });
      const handler = () => Brick.DurableDeferred.await(Approval);
      const a = process_(fast, order.toLayer(handler));
      const b = process_(fast);
      await a.runPromise(order.execute({ id: "p1" }, { discard: true }));
      const executionId = await idOf(order, "p1");
      await waitFor(
        async () => (await runRows(order))[0]?.status === "running",
      );
      await Bun.sleep(100);
      await b.runPromise(
        Brick.DurableDeferred.succeed(Approval, {
          token: Brick.DurableDeferred.tokenFromExecutionId(Approval, {
            workflow: order,
            executionId,
          }),
          value: "approved",
        }),
      );
      await waitFor(async () => (await runRows(order))[0]?.status === "done");
      expect(await poll(a, order, executionId)).toMatchObject({
        _tag: "Complete",
      });
      await a.dispose();
      await b.dispose();
    });

    it("polls a run as complete once its row says done, before the run has left the process", async () => {
      const order = make();
      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      // A handle whose write that ends a run commits, then holds until `release`.
      const holdingFinish = () => {
        const handle = env.database();
        const wrap = (db: any) =>
          new Proxy(db, {
            get: (target, key) =>
              key === "update"
                ? (table: unknown) => {
                    const update = target.update(table);
                    return {
                      set: (values: { status?: string }) => {
                        const query = update.set(values);
                        if (values.status !== "done") return query;
                        return {
                          where: (...args: unknown[]) =>
                            Effect.tap(query.where(...args), () =>
                              Effect.promise(() => gate),
                            ),
                        };
                      },
                    };
                  }
                : Reflect.get(target, key),
          });
        return {
          ...handle,
          layer: Layer.effect(
            handle.Database,
            Effect.map(handle.Database, wrap),
          ).pipe(Layer.provide(handle.layer)),
        } as Brick.AnyDatabaseHandle;
      };
      const a = processOn(
        holdingFinish,
        slow,
        order.toLayer(() => Effect.succeed("ok")),
      );
      try {
        await a.runPromise(order.execute({ id: "h1" }, { discard: true }));
        const executionId = await idOf(order, "h1");
        await waitFor(async () => (await runRows(order))[0]?.status === "done");
        expect(await poll(a, order, executionId)).toMatchObject({
          _tag: "Complete",
        });
      } finally {
        release();
        await a.dispose();
      }
    });

    it("stops running a run another process took, and runs it again when that lease runs out", async () => {
      const order = make();
      let started = 0;
      let interrupted = 0;
      let open = false;
      const handler = () =>
        Brick.Activity.make({
          name: "work",
          execute: Effect.suspend(() => {
            started++;
            return open
              ? Effect.void
              : Effect.never.pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => void interrupted++),
                  ),
                );
          }),
        }).pipe(Effect.as("ok"));
      const a = process_(fast, order.toLayer(handler));
      await a.runPromise(order.execute({ id: "l1" }, { discard: true }));
      await waitFor(() => started === 1);
      const executionId = await idOf(order, "l1");
      // Another process holds it now, as after a lease that ran out here.
      await setRun(
        order,
        executionId,
        `owner = 'other', lease_until = ${Date.now() + 60_000}`,
      );
      await waitFor(() => interrupted === 1);
      await a.runPromise(Effect.sleep(300));
      expect(started).toBe(1);

      // Its lease runs out: a process takes the run again, and finishes it.
      open = true;
      await setRun(order, executionId, `lease_until = ${Date.now() - 1}`);
      await waitFor(async () => (await runRows(order))[0]?.status === "done");
      expect(started).toBe(2);
      await a.dispose();
    });

    it("suspends a parent whose child another process holds, and wakes it when that child finishes", async () => {
      const child = make();
      const parent = make();
      const Approval = Brick.DurableDeferred.make("Approval", {
        success: Schema.String,
      });
      const childHandler = () => Brick.DurableDeferred.await(Approval);
      const parentHandler = (payload: { id: string }) =>
        Effect.map(
          child.execute({ id: payload.id }),
          (value) => `got ${value}`,
        );
      const a = process_(fast, child.toLayer(childHandler));
      const b = process_(
        fast,
        child.toLayer(childHandler),
        parent.toLayer(parentHandler),
      );
      await a.runPromise(child.execute({ id: "c1" }, { discard: true }));
      await b.runPromise(Effect.void);
      const childId = await idOf(child, "c1");
      await waitFor(
        async () => (await runRows(child, childId))[0]?.status === "running",
      );
      // The child is suspended in A: the parent in B must suspend too, not poll for it.
      await b.runPromise(parent.execute({ id: "c1" }, { discard: true }));
      const parentId = await idOf(parent, "c1");
      await waitFor(async () => !!(await poll(b, parent, parentId)), 1500);
      expect(await poll(b, parent, parentId)).toMatchObject({
        _tag: "Suspended",
      });

      await a.runPromise(
        Brick.DurableDeferred.succeed(Approval, {
          token: Brick.DurableDeferred.tokenFromExecutionId(Approval, {
            workflow: child,
            executionId: childId,
          }),
          value: "approved",
        }),
      );
      await waitFor(
        async () => (await runRows(parent, parentId))[0]?.status === "done",
      );
      expect(await poll(b, parent, parentId)).toMatchObject({
        exit: { value: "got approved" },
      });
      await a.dispose();
      await b.dispose();
    });

    it("does not take a run from this process when it starts while the leases are renewed", async () => {
      const order = make();
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      // Leases of 30 ms are renewed every 10: a renewal runs between most starts.
      const runtime = process_(
        { leaseMs: 30, retention: false },
        order.toLayer((() =>
          Brick.Activity.make({ name: "wait", execute: Effect.never })) as any),
      );
      await runtime.runPromise(
        Effect.forEach(
          Array.from({ length: 300 }, (_, i) => i),
          (i) => order.execute({ id: `s${i}` }, { discard: true }),
          { concurrency: 8 },
        ),
      );
      await Bun.sleep(100);
      const taken = warn.mock.calls.filter(([message]) =>
        String(message).includes("taken by another process"),
      );
      warn.mockRestore();
      await runtime.dispose();
      expect(taken).toHaveLength(0);
    });

    it("keeps a finished child run while its parent has not finished, so the parent's replay does not run the child again", async () => {
      const child = make();
      const parent = make();
      const Gate = Brick.DurableDeferred.make("Gate", {
        success: Schema.String,
      });
      let worked = 0;
      const childHandler = () =>
        Brick.Activity.make({
          name: "work",
          execute: Effect.sync(() => void worked++),
        }).pipe(Effect.as("child"));
      const parentHandler = (payload: { id: string }) =>
        Effect.gen(function* () {
          const made = yield* child.execute({ id: payload.id });
          return `${made} ${yield* Brick.DurableDeferred.await(Gate)}`;
        });
      const layers: Layer.Layer<
        never,
        never,
        Brick.WorkflowEngine.WorkflowEngine
      >[] = [child.toLayer(childHandler), parent.toLayer(parentHandler)];
      const first = process_(slow, ...layers);
      await first.runPromise(parent.execute({ id: "k1" }, { discard: true }));
      const childId = await idOf(child, "k1");
      const parentId = await idOf(parent, "k1");
      await waitFor(
        async () => (await runRows(child, childId))[0]?.status === "done",
      );
      await first.runPromise(Effect.sleep(50));
      await first.dispose();
      await setRun(child, childId, `finished_at = ${Date.now() - 8 * DAY}`);

      // A process whose retention sweep runs now: the child is past it, but its parent is not done.
      const second = process_({ leaseMs: 600_000 }, ...layers);
      await second.runPromise(Effect.sleep(300));
      expect((await stateRows(childId)).length).toBeGreaterThan(0);
      await second.runPromise(
        Brick.DurableDeferred.succeed(Gate, {
          token: Brick.DurableDeferred.tokenFromExecutionId(Gate, {
            workflow: parent,
            executionId: parentId,
          }),
          value: "open",
        }),
      );
      await waitFor(
        async () => (await runRows(parent, parentId))[0]?.status === "done",
      );
      expect(worked).toBe(1);
      expect(await poll(second, parent, parentId)).toMatchObject({
        exit: { value: "child open" },
      });
      await second.dispose();
    });

    it("keeps running a run it took from a process of an older version, which wrote it without a status", async () => {
      const order = make();
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      let started = 0;
      let interrupted = 0;
      const handler = () =>
        Brick.Activity.make({
          name: "work",
          execute: Effect.suspend(() => {
            started++;
            return Effect.never.pipe(
              Effect.onInterrupt(() => Effect.sync(() => void interrupted++)),
            );
          }),
        });
      const runtime = process_(fast, order.toLayer(handler as any));
      await runtime.runPromise(Effect.void);
      // What a process of the older version leaves: a run with no status, run or owner.
      const executionId = await idOf(order, "n1");
      await env.rows(
        `insert into brick_workflow_state (key, value) values ('execution/${order._tag}/${executionId}', '${JSON.stringify({ payload: { id: "n1" }, done: false })}') returning key`,
      );
      await runtime.runPromise(order.execute({ id: "n1" }, { discard: true }));
      // Several renewals later it is still this process's, and running.
      await runtime.runPromise(Effect.sleep(600));
      const taken = warn.mock.calls.filter(([message]) =>
        String(message).includes("taken by another process"),
      );
      warn.mockRestore();
      expect(taken).toHaveLength(0);
      expect(started).toBe(1);
      expect(interrupted).toBe(0);
      expect((await runRows(order, executionId))[0]).toMatchObject({
        status: "running",
        owner: expect.any(String),
      });
      expect(await stateRows(executionId)).toHaveLength(1);
      await runtime.dispose();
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
      // Not the shared table: this test drops it.
      const { database, rows } = (await env.isolated?.()) ?? env;
      // The table as an older version made it: a key and a value.
      await rows(`drop table if exists brick_workflow_state`);
      await rows(
        `create table brick_workflow_state (key text primary key, value text not null)`,
      );
      const insert = (k: string, v: string) =>
        rows(
          `insert into brick_workflow_state (key, value) values ('${k}', '${v.replaceAll("'", "''")}') returning key`,
        );
      await insert(key("old-done"), finished(legacy));
      await insert(key("old-failed"), finished(legacyFailure));
      await insert("activity/old-done/step/1", legacy);
      await insert(
        key(running),
        JSON.stringify({ payload: { id: "was-running" }, done: false }),
      );

      const runtime = processOn(
        database,
        slow,
        order.toLayer(() => Effect.succeed("replayed")),
      );
      await runtime.runPromise(Effect.void);
      await waitFor(
        async () => (await runRows(order, running, rows))[0]?.status === "done",
      );
      const columns = await rows(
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
        Number((await runRows(order, "old-done", rows))[0]!.finished_at),
      ).toBeLessThan(Date.now() - 2 * DAY);
      await runtime.dispose();
    });

    it("hands the result to a caller that was waiting when this process lost the run to another", async () => {
      const order = make();
      let open = false;
      const handler = () =>
        Brick.Activity.make({
          name: "work",
          execute: Effect.suspend(() => (open ? Effect.void : Effect.never)),
        }).pipe(Effect.as("ok"));
      const a = process_(fast, order.toLayer(handler));
      const b = process_(fast, order.toLayer(handler));
      // A's caller waits for the result.
      const caller = a.runPromise(Effect.exit(order.execute({ id: "w1" })));
      const settled = caller.then(() => true);
      const executionId = await idOf(order, "w1");
      await waitFor(async () => (await runRows(order))[0]?.owner != null);
      // Another process holds it now, as after a lease that ran out here.
      await setRun(
        order,
        executionId,
        `owner = 'other', lease_until = ${Date.now() + 60_000}`,
      );
      await Bun.sleep(500);
      expect(
        await Promise.race([settled, Bun.sleep(10).then(() => false)]),
      ).toBe(false);
      // Its lease runs out: a process finishes the run, and the caller gets the result.
      open = true;
      await setRun(order, executionId, `lease_until = ${Date.now() - 1}`);
      const exit = await Promise.race([
        caller,
        Bun.sleep(4000).then(() => "timed out" as const),
      ]);
      await a.dispose();
      await b.dispose();
      expect(exit).toMatchObject({ _tag: "Success", value: "ok" });
    });

    it("does not keep a finished run in memory, and still answers for it", async () => {
      const order = make();
      const instances: WeakRef<object>[] = [];
      const handler = () =>
        Effect.gen(function* () {
          instances.push(
            new WeakRef(yield* Brick.WorkflowEngine.WorkflowInstance),
          );
          return "ok";
        });
      const runtime = process_(slow, order.toLayer(handler));
      for (let i = 0; i < 40; i++)
        expect(await runtime.runPromise(order.execute({ id: `m${i}` }))).toBe(
          "ok",
        );
      for (let i = 0; i < 5; i++) {
        await Bun.sleep(20);
        Bun.gc(true);
      }
      // The last few can still be on the stack of a fiber that has just ended.
      expect(
        instances.filter((ref) => ref.deref() !== undefined).length,
      ).toBeLessThan(10);
      // Asked again, it answers from its row: the handler does not run again.
      expect(await runtime.runPromise(order.execute({ id: "m3" }))).toBe("ok");
      expect(instances).toHaveLength(40);
      expect(await poll(runtime, order, await idOf(order, "m3"))).toMatchObject(
        { _tag: "Complete" },
      );
      await runtime.dispose();
    });

    it("lets the process run between retention sweep batches, so a lease is renewed on time", async () => {
      const order = make();
      const keep = `Keep${order._tag}`;
      // A short lease: the sweep runs on the engine's turn, every leaseMs / 3, and the default
      // lease would leave the rows waiting 10 s for the turn after the insert.
      const runtime = process_(
        { leaseMs: 400, retention: { intervalMs: 100 } },
        order.toLayer((() => Effect.void) as any),
      );
      await runtime.runPromise(Effect.void);
      // Many finished runs, all past retention: the sweep deletes them 500 at a time.
      await env.rows(
        `with recursive n(i) as (select 1 union all select i + 1 from n where i < 5000) insert into brick_workflow_state (key, value, run_id, status, finished_at) select 'execution/${keep}/' || i, '{}', '${keep}' || i, 'done', 1 from n returning 1`,
      );
      // Count the turns of the event loop, which a timer such as the lease renewal needs to run.
      let turns = 0;
      let ticking = true;
      const tick = () => {
        turns++;
        if (ticking) setImmediate(tick);
      };
      setImmediate(tick);
      const left = async () =>
        Number(
          (
            await env.rows(
              `select count(*) as n from brick_workflow_state where status = 'done' and run_id like '${keep}%'`,
            )
          )[0]!.n,
        );
      let most = 0;
      try {
        let seen = await left();
        let at = turns;
        while (seen > 0) {
          await new Promise((resolve) => setImmediate(resolve));
          const now = await left();
          most = Math.max(most, (seen - now) / Math.max(1, turns - at));
          seen = now;
          at = turns;
        }
      } finally {
        ticking = false;
        await runtime.dispose();
      }
      // At most a batch or two per turn. On SQLite each statement holds the thread: a sweep that does not yield between batches deleted some 17000 runs in one turn, and a lease could run out meanwhile.
      expect(most).toBeLessThanOrEqual(1000);
    }, 30_000);

    it("takes a run an older version wrote after this process started", async () => {
      const order = make();
      let ran = 0;
      const runtime = process_(
        fast,
        order.toLayer(() =>
          Effect.sync(() => {
            ran++;
            return "late";
          }),
        ),
      );
      await runtime.runPromise(Effect.void);
      // What a process of the older version leaves: a run with no status, run or owner.
      const executionId = await idOf(order, "o1");
      await env.rows(
        `insert into brick_workflow_state (key, value) values ('execution/${order._tag}/${executionId}', '${JSON.stringify({ payload: { id: "o1" }, done: false })}') returning key`,
      );
      await waitFor(
        async () => (await runRows(order, executionId))[0]?.status === "done",
      );
      expect(ran).toBe(1);
      await runtime.dispose();
    });

    it("starts many engines at once on a fresh database and on a table an older version made", async () => {
      const order = make();
      const startAll = async (
        database: () => Brick.AnyDatabaseHandle,
        n: number,
      ) => {
        const runtimes = Array.from({ length: n }, () =>
          processOn(database, slow, order.toLayer((() => Effect.void) as any)),
        );
        const results = await Promise.allSettled(
          runtimes.map((runtime) => runtime.runPromise(Effect.void)),
        );
        await Promise.all(runtimes.map((runtime) => runtime.dispose()));
        return results
          .filter((result) => result.status === "rejected")
          .map((result) => String(result.reason));
      };
      for (let round = 0; round < 3; round++) {
        const { database, rows } = (await env.isolated?.()) ?? env;
        await rows(`drop table if exists brick_workflow_state`);
        expect(await startAll(database, 8)).toEqual([]);
        await rows(`drop table if exists brick_workflow_state`);
        await rows(
          `create table brick_workflow_state (key text primary key, value text not null)`,
        );
        expect(await startAll(database, 8)).toEqual([]);
      }
    });
  });
}
