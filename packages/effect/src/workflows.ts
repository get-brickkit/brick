import { eq, like, sql } from "drizzle-orm";
import { pgTable, text as pgText } from "drizzle-orm/pg-core";
import { sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  Layer,
  Option,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import { Workflow, WorkflowEngine } from "effect/workflow";
import type { SqlError } from "effect/sql/SqlError";
import type { AnyDatabaseHandle } from "./db";

export {
  Activity,
  DurableClock,
  DurableDeferred,
  Workflow,
  WorkflowEngine,
} from "effect/workflow";

/** The table the database-backed engine keeps its state in. It creates it when missing. */
export const WORKFLOW_TABLE = "brick_workflow_state";

const AnyOrVoid = Schema.Union([Schema.Any, Schema.Void]);
const resultCodec = Schema.toCodecJson(
  Workflow.Result({ success: AnyOrVoid, error: AnyOrVoid }),
);
// A value of `undefined` has no JSON form, as the engines' own deferred results do.
const jsonable = (result: Workflow.Result<unknown, unknown>) =>
  result._tag === "Complete"
    ? new Workflow.Complete({
        exit: Exit.map(result.exit, (value: unknown) => value ?? null),
      })
    : result;
const encodeResult = (result: Workflow.Result<unknown, unknown>) =>
  Effect.map(
    Schema.encodeUnknownEffect(resultCodec)(jsonable(result)),
    (encoded) => JSON.stringify(encoded),
  ).pipe(Effect.orDie);
export const decodeResult = (text: string) =>
  Schema.decodeUnknownEffect(resultCodec)(JSON.parse(text)).pipe(
    Effect.orDie,
  ) as Effect.Effect<Workflow.Result<unknown, unknown>>;

/**
 * The rows of the engine's state, which the dashboard reads for its Workflows
 * view. `workflowEngine` provides it beside the engine; `brick()` reads it from
 * the app's runtime. The keys are the engine's own, so it is read with
 * `workflowWorld` only.
 */
export class WorkflowState extends Context.Service<
  WorkflowState,
  {
    readonly get: (key: string) => Effect.Effect<string | undefined>;
    readonly list: (
      prefix: string,
    ) => Effect.Effect<readonly { key: string; value: string }[]>;
  }
>()("@brickkit/effect/WorkflowState") {}

/** The key prefixes of the state: `execution/<workflow>/<id>`, `activity/<id>/<name>/<attempt>` and its `activity-at/` time. */
export const stateKeys = {
  execution: (name: string, id: string) => `execution/${name}/${id}`,
  activity: (id: string, name: string, attempt: number) =>
    `activity/${id}/${name}/${attempt}`,
  activityAt: (id: string, name: string, attempt: number) =>
    `activity-at/${id}/${name}/${attempt}`,
} as const;

/** Rows of `key` and `value`: one kind of record per key prefix. */
function makeStore(database: AnyDatabaseHandle, db: any) {
  const table: any =
    database.engine === "sqlite"
      ? sqliteTable(WORKFLOW_TABLE, {
          key: sqliteText("key").primaryKey(),
          value: sqliteText("value").notNull(),
        })
      : pgTable(WORKFLOW_TABLE, {
          key: pgText("key").primaryKey(),
          value: pgText("value").notNull(),
        });
  const create = sql.raw(
    `create table if not exists ${WORKFLOW_TABLE} (key text primary key, value text not null)`,
  );
  const dead = <A>(effect: Effect.Effect<A, unknown>) => Effect.orDie(effect);
  return {
    create: () =>
      dead(
        (database.engine === "sqlite"
          ? db.run(create)
          : db.execute(create)) as Effect.Effect<unknown, unknown>,
      ),
    get: (key: string) =>
      dead(
        Effect.map(
          db.select().from(table).where(eq(table.key, key)) as Effect.Effect<
            { value: string }[],
            unknown
          >,
          (rows) => rows[0]?.value,
        ),
      ),
    set: (key: string, value: string) =>
      dead(
        db.insert(table).values({ key, value }).onConflictDoUpdate({
          target: table.key,
          set: { value },
        }) as Effect.Effect<unknown, unknown>,
      ),
    list: (prefix: string) =>
      dead(
        Effect.map(
          db
            .select()
            .from(table)
            .where(like(table.key, `${prefix}%`)) as Effect.Effect<
            { key: string; value: string }[],
            unknown
          >,
          (rows) => rows.filter((row) => row.key.startsWith(prefix)),
        ),
      ),
  };
}

const RetryingExecution = Context.Reference<string | undefined>(
  "effect/workflow/Activity/RetryingExecution",
  { defaultValue: () => undefined },
);

/** Reuses `prev` while it is still an empty child of `parent`, so replays that register nothing do not grow `parent`. */
const reuseOrForkScope = (
  prev: Scope.Closeable | undefined,
  parent: Scope.Scope,
): Scope.Closeable =>
  prev !== undefined && prev.parent === parent && prev.state._tag === "Empty"
    ? prev
    : Scope.forkUnsafe(parent);

type WakeMode = "explicit" | "automatic";
type Run = Workflow.Result<unknown, unknown>;
type Execute = (
  payload: object,
  executionId: string,
) => Effect.Effect<
  unknown,
  unknown,
  WorkflowEngine.WorkflowInstance | WorkflowEngine.WorkflowEngine
>;

const isUnwakeable = (result: Run, mode: WakeMode) =>
  result._tag === "Complete" ||
  (mode === "automatic" && result.failed === true);

/**
 * A workflow engine that keeps its state in the app's database, so a run
 * survives a restart. It runs workflows as the in-memory engine of
 * `effect/workflow` does, and writes through what a restart needs:
 *
 * - each execution with its payload, until it finishes;
 * - the result of each activity attempt that finished;
 * - each durable deferred that completed;
 * - the wake time of each durable clock.
 *
 * When a workflow registers (its `toLayer`), the executions of it that never
 * finished start again. They replay, reading the saved results, so an activity
 * that finished does not run twice; a durable clock sleeps only what was left.
 *
 * It creates the `brick_workflow_state` table on first use. Put it in the app's
 * `layer`, with the workflows' `toLayer` layers provided by it.
 *
 * @example
 * const engine = workflowEngine(database);
 * brick({ services, layer: Layer.mergeAll(engine, Layer.provide(OrderFlow.toLayer(run), engine)) });
 */
export function workflowEngine(
  database: AnyDatabaseHandle,
): Layer.Layer<WorkflowEngine.WorkflowEngine, SqlError> {
  const build = Effect.gen(function* () {
    const db = yield* database.Database;
    const store = makeStore(database, db);
    yield* store.create();
    const scope = yield* Effect.scope;

    const executionKey = stateKeys.execution;
    const activityKey = stateKeys.activity;
    const deferredKey = (id: string, name: string) => `deferred/${id}/${name}`;
    const clockKey = (id: string, name: string) => `clock/${id}/${name}`;
    const sleepKey = (id: string, name: string, attempt: number) =>
      `sleep/${id}/${name}/${attempt}`;

    /**
     * `DurableClock.sleep` of at most 60 seconds is an in-memory sleep inside an
     * activity named `DurableClock/<name>`. Its wake time is saved on the first
     * attempt, so a replay after a restart sleeps only what was left.
     */
    const resumableSleep = (key: string) =>
      Effect.updateService(Clock.Clock, (clock) =>
        Object.create(clock, {
          sleep: {
            value: (duration: Duration.Duration) =>
              Effect.gen(function* () {
                const saved = yield* store.get(key);
                const wakeAt =
                  saved === undefined
                    ? Date.now() + Duration.toMillis(duration)
                    : Number(saved);
                if (saved === undefined) yield* store.set(key, String(wakeAt));
                return yield* clock.sleep(
                  Duration.millis(Math.max(0, wakeAt - Date.now())),
                );
              }),
          },
        }),
      );

    const workflows = new Map<
      string,
      { workflow: Workflow.Any; execute: Execute; scope: Scope.Scope }
    >();

    type ExecutionState = {
      readonly payload: object;
      readonly execute: Execute;
      readonly parents: Set<string>;
      instance: WorkflowEngine.WorkflowInstance["Service"];
      interrupted: boolean;
      interruptedUnsafe: boolean;
      resumeRequested: WakeMode | undefined;
      fiber: Fiber.Fiber<Run> | undefined;
      readonly done: Deferred.Deferred<void>;
      scope: Scope.Closeable;
    };
    const executions = new Map<string, ExecutionState>();
    const activities = new Map<string, { exit: Exit.Exit<Run> | undefined }>();
    const deferredState = WorkflowEngine.makeDeferredState();
    const deferredResults = new Map<string, Exit.Exit<any, any>>();
    const clocks = yield* FiberMap.make<string>();
    const runSetup = Semaphore.makeUnsafe(1);
    // Wall-clock time, like a run's own; a step ending in the same millisecond as the last one is stamped later.
    let lastStamp = 0;
    const stamp = () => (lastStamp = Math.max(Date.now(), lastStamp + 0.001));

    /** Marks the execution done, with its result, which `poll` reads once the process that ran it is gone. */
    const finish = (name: string, executionId: string, result: Run) =>
      Effect.flatMap(store.get(executionKey(name, executionId)), (row) =>
        row === undefined
          ? Effect.void
          : Effect.flatMap(encodeResult(result), (saved) =>
              Effect.asVoid(
                store.set(
                  executionKey(name, executionId),
                  JSON.stringify({
                    ...JSON.parse(row),
                    done: true,
                    result: saved,
                    completedAt: Date.now(),
                  }),
                ),
              ),
            ),
      );

    /** The result of an execution that finished before this process started, if it did. */
    const saved = (name: string, executionId: string) =>
      Effect.gen(function* () {
        const row = yield* store.get(executionKey(name, executionId));
        const { result } = row ? JSON.parse(row) : ({} as { result?: string });
        return result === undefined
          ? Option.none<Run>()
          : Option.some(yield* decodeResult(result));
      });

    const resume: (executionId: string, mode: WakeMode) => Effect.Effect<void> =
      Effect.fnUntraced(function* (
        executionId: string,
        mode: WakeMode,
      ): Effect.fn.Return<void> {
        const state = executions.get(executionId);
        if (!state) return;
        const exit = state.fiber?.pollUnsafe();
        if (exit && exit._tag === "Success" && isUnwakeable(exit.value, mode)) {
          return;
        } else if (state.fiber && !exit) {
          const requested = state.resumeRequested;
          state.resumeRequested =
            mode === "explicit" ? mode : (requested ?? mode);
          if (requested === undefined) {
            yield* Fiber.await(state.fiber).pipe(
              Effect.flatMap(() => {
                const mode = state.resumeRequested!;
                state.resumeRequested = undefined;
                return resume(executionId, mode);
              }),
              Effect.forkIn(scope),
            );
          }
          return;
        }

        const entry = workflows.get(state.instance.workflow._tag)!;
        if (state.scope.state._tag === "Closed")
          state.scope = Scope.makeUnsafe();
        const executionScope = state.scope;
        state.instance.awaitedDeferreds.clear();
        const instance = WorkflowEngine.WorkflowInstance.initial(
          state.instance.workflow,
          state.instance.executionId,
          { scope: reuseOrForkScope(state.instance.scope, executionScope) },
        );
        state.instance = instance;
        state.fiber = yield* state
          .execute(state.payload, state.instance.executionId)
          .pipe(
            Effect.onExit((exit) => {
              if (
                !state.interrupted ||
                (!state.interruptedUnsafe &&
                  !instance.suspended &&
                  !instance.abandoned &&
                  !(
                    Context.get(
                      instance.workflow.annotations,
                      Workflow.SuspendOnFailure,
                    ) && Exit.isFailure(exit)
                  ))
              )
                return Effect.void;
              instance.interrupted = true;
              instance.suspended = false;
              return Effect.withFiber((fiber) =>
                Effect.interruptible(Fiber.interrupt(fiber)),
              );
            }),
            (effect) => deferredState.trackRun(instance, effect),
            Workflow.intoResult,
            Effect.provideService(RetryingExecution, undefined),
            Effect.provideService(WorkflowEngine.WorkflowInstance, instance),
            Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
            Effect.onExit((exit) => {
              if (Exit.isSuccess(exit) && exit.value._tag === "Suspended")
                return Effect.void;
              const close = Scope.close(executionScope, Exit.void);
              if (Exit.isFailure(exit)) return close;
              const wakeParents = (fiber: Fiber.Fiber<unknown, unknown>) =>
                Fiber.await(fiber).pipe(
                  Effect.flatMap(() =>
                    Effect.forEach(
                      state.parents,
                      (parent) =>
                        Effect.forkIn(resume(parent, "automatic"), scope),
                      { discard: true },
                    ),
                  ),
                  Effect.forkIn(scope),
                );
              return close.pipe(
                Effect.andThen(
                  finish(
                    instance.workflow._tag,
                    instance.executionId,
                    exit.value,
                  ),
                ),
                Effect.andThen(Deferred.succeed(state.done, void 0)),
                Effect.ensuring(Effect.withFiber(wakeParents)),
              );
            }),
            Effect.forkIn(entry.scope),
          ) as Effect.Effect<Fiber.Fiber<Run>>;
      }, runSetup.withPermits(1));

    const start = (
      workflow: Workflow.Any,
      options: {
        readonly executionId: string;
        readonly payload: object;
        readonly discard: boolean;
        readonly parent?:
          | WorkflowEngine.WorkflowInstance["Service"]
          | undefined;
        readonly detached?: boolean | undefined;
      },
    ) =>
      Effect.gen(function* () {
        const entry = workflows.get(workflow._tag);
        if (!entry)
          return yield* Effect.orDie(
            Effect.fail(`Workflow ${workflow._tag} is not registered`),
          );
        const parentId = options.detached
          ? undefined
          : options.parent?.executionId;
        let state = executions.get(options.executionId);
        if (!state) {
          const key = executionKey(workflow._tag, options.executionId);
          if ((yield* store.get(key)) === undefined)
            yield* store.set(
              key,
              JSON.stringify({
                payload: options.payload,
                done: false,
                startedAt: Date.now(),
              }),
            );
          state = {
            payload: options.payload,
            execute: entry.execute,
            instance: WorkflowEngine.WorkflowInstance.initial(
              workflow,
              options.executionId,
            ),
            interrupted: false,
            interruptedUnsafe: false,
            resumeRequested: undefined,
            fiber: undefined,
            done: Deferred.makeUnsafe(),
            scope: Scope.makeUnsafe(),
            parents: new Set(parentId === undefined ? [] : [parentId]),
          };
          executions.set(options.executionId, state);
          yield* resume(options.executionId, "explicit");
        } else if (parentId !== undefined) {
          state.parents.add(parentId);
        }
        if (options.discard) return;
        const instance = state.instance;
        const exit = yield* Fiber.await(state.fiber!);
        if (
          Exit.isFailure(exit) &&
          Cause.hasInterruptsOnly(exit.cause) &&
          instance.suspended
        )
          return new Workflow.Suspended({}) as any;
        return (yield* exit) as any;
      });

    const engine: WorkflowEngine.WorkflowEngine["Service"] =
      WorkflowEngine.makeUnsafe({
        register: Effect.fnUntraced(function* (workflow, execute) {
          const entry = {
            workflow,
            execute,
            scope: yield* Effect.scope,
          };
          workflows.set(workflow._tag, entry);
          const prefix = executionKey(workflow._tag, "");
          for (const { key, value } of yield* store.list(prefix)) {
            const row = JSON.parse(value) as { payload: object; done: boolean };
            if (row.done) continue;
            yield* start(workflow, {
              executionId: key.slice(prefix.length),
              payload: row.payload,
              discard: true,
            });
          }
        }),
        execute: start as never,
        awaitComplete: (_workflow, executionId) =>
          Effect.suspend(() => {
            const state = executions.get(executionId);
            return state ? Deferred.await(state.done) : Effect.never;
          }),
        interrupt: Effect.fnUntraced(function* (_workflow, executionId) {
          const state = executions.get(executionId);
          if (!state) return;
          state.interrupted = true;
          yield* resume(executionId, "explicit");
        }),
        interruptUnsafe: Effect.fnUntraced(function* (_workflow, executionId) {
          const state = executions.get(executionId);
          if (!state) return;
          state.interrupted = true;
          state.interruptedUnsafe = true;
          if (state.fiber) yield* Fiber.interrupt(state.fiber);
          yield* resume(executionId, "explicit");
        }),
        resume: (_workflow, executionId) => resume(executionId, "explicit"),
        activityExecute: Effect.fnUntraced(function* (activity, attempt) {
          const instance = yield* WorkflowEngine.WorkflowInstance;
          const activityId = `${instance.executionId}/${activity.name}/${attempt}`;
          const key = activityKey(instance.executionId, activity.name, attempt);
          let state = activities.get(activityId);
          if (state) {
            const exit = state.exit;
            if (
              exit &&
              exit._tag === "Success" &&
              exit.value._tag === "Suspended"
            )
              state.exit = undefined;
            else if (exit) return yield* exit;
          } else {
            const saved = yield* store.get(key);
            state = {
              exit:
                saved === undefined
                  ? undefined
                  : Exit.succeed(yield* decodeResult(saved)),
            };
            activities.set(activityId, state);
            if (state.exit) return yield* state.exit;
          }
          if (
            executions.get(instance.executionId)?.interrupted &&
            !instance.interrupted
          )
            return new Workflow.Suspended({});
          const activityInstance = WorkflowEngine.WorkflowInstance.initial(
            instance.workflow,
            instance.executionId,
          );
          activityInstance.interrupted = instance.interrupted;
          const tracked = state;
          return yield* activity.executeEncoded.pipe(
            activity.name.startsWith("DurableClock/")
              ? resumableSleep(
                  sleepKey(instance.executionId, activity.name, attempt),
                )
              : (effect) => effect,
            Workflow.intoResult,
            Effect.provideService(
              WorkflowEngine.WorkflowInstance,
              activityInstance,
            ),
            Effect.tap((result) =>
              result._tag === "Complete"
                ? Effect.flatMap(encodeResult(result), (saved) =>
                    Effect.andThen(
                      store.set(key, saved),
                      // When it finished: the dashboard's Workflows view shows it.
                      store.set(
                        stateKeys.activityAt(
                          instance.executionId,
                          activity.name,
                          attempt,
                        ),
                        String(stamp()),
                      ),
                    ),
                  )
                : Effect.void,
            ),
            Effect.onExit((exit) => {
              tracked.exit =
                Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                  ? undefined
                  : exit;
              return Effect.void;
            }),
          );
        }),
        poll: (workflow, executionId) =>
          Effect.suspend(() => {
            const state = executions.get(executionId);
            if (!state) return saved(workflow._tag, executionId);
            const exit = state.fiber?.pollUnsafe();
            if (!exit) return Effect.succeedNone;
            return exit._tag === "Success"
              ? Effect.succeedSome(exit.value)
              : Effect.die(exit.cause);
          }),
        deferredResult: Effect.fnUntraced(function* (deferred) {
          const instance = yield* WorkflowEngine.WorkflowInstance;
          const id = `${instance.executionId}/${deferred.name}`;
          const known = deferredResults.get(id);
          if (known) return Option.some(known);
          const saved = yield* store.get(
            deferredKey(instance.executionId, deferred.name),
          );
          if (saved === undefined) return Option.none();
          const result = yield* decodeResult(saved);
          if (result._tag !== "Complete") return Option.none();
          deferredResults.set(id, result.exit);
          return Option.some(result.exit);
        }),
        deferredDone: (options) =>
          Effect.suspend(() => {
            const id = `${options.executionId}/${options.deferredName}`;
            if (deferredResults.has(id)) return Effect.void;
            deferredResults.set(id, options.exit);
            const wake = Effect.andThen(
              deferredState.deferredDone(
                options.executionId,
                options.deferredName,
              ),
              resume(options.executionId, "automatic"),
            );
            return Effect.flatMap(
              Effect.flatMap(
                encodeResult(new Workflow.Complete({ exit: options.exit })),
                (saved) =>
                  store.set(
                    deferredKey(options.executionId, options.deferredName),
                    saved,
                  ),
              ),
              () =>
                Effect.flatMap(
                  Effect.serviceOption(WorkflowEngine.WorkflowInstance),
                  (instance) =>
                    Option.isSome(instance) &&
                    instance.value.executionId === options.executionId
                      ? wake.pipe(Effect.forkIn(scope), Effect.asVoid)
                      : wake,
                ),
            );
          }),
        scheduleClock: (workflow, options) =>
          Effect.gen(function* () {
            const key = clockKey(options.executionId, options.clock.name);
            const saved = yield* store.get(key);
            const wakeAt =
              saved === undefined
                ? Date.now() + Duration.toMillis(options.clock.duration)
                : Number(saved);
            if (saved === undefined) yield* store.set(key, String(wakeAt));
            yield* engine
              .deferredDone(options.clock.deferred, {
                workflowName: workflow._tag,
                executionId: options.executionId,
                deferredName: options.clock.deferred.name,
                exit: Exit.void,
              })
              .pipe(
                Effect.delay(Math.max(0, wakeAt - Date.now())),
                FiberMap.run(
                  clocks,
                  `${options.executionId}/${options.clock.name}`,
                  { onlyIfMissing: true },
                ),
                Effect.asVoid,
              );
          }),
      });
    return Context.make(WorkflowEngine.WorkflowEngine, engine).pipe(
      Context.add(WorkflowState, { get: store.get, list: store.list }),
    );
  });
  return Layer.effectContext(build).pipe(
    Layer.provide(database.layer),
  ) as never;
}
