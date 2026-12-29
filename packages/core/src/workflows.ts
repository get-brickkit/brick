import { randomUUID } from "node:crypto";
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
  Schedule,
  Scope,
  Semaphore,
} from "effect";
import { Workflow, WorkflowEngine } from "effect/workflow";
import type { SqlError } from "effect/sql/SqlError";
import { isSqliteFile, type DatabaseHandle } from "./db";
import { liveClock, pollUnref } from "./events/unref";
import { engineSqliteFiles, useFeature } from "./features";
import { ProcessRole } from "./role";
import { makeStore, runIdOf } from "./workflow-store";
import { prettyCause } from "./validation-issues";
import { isRegistered } from "./events/workflow";
import { asRun, asStored, asTold } from "./told";
import { logLineOf, tell } from "./failures";

export {
  Activity,
  DurableClock,
  DurableDeferred,
  Workflow,
  WorkflowEngine,
} from "effect/workflow";

export { WORKFLOW_TABLE } from "./workflow-store";

const AnyOrVoid = /* @__PURE__ */ Schema.Union([Schema.Any, Schema.Void]);
const resultCodec = /* @__PURE__ */ Schema.toCodecJson(
  /* @__PURE__ */ Workflow.Result({ success: AnyOrVoid, error: AnyOrVoid }),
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

const toldDefects = <E>(cause: Cause.Cause<E>, mark = asTold<E>) =>
  // A failure that the workflow declares is for its caller, and was not told of.
  Cause.fromReasons<E>(
    cause.reasons.flatMap((reason) =>
      Cause.isDieReason(reason)
        ? mark(Cause.fromReasons<E>([reason])).reasons
        : [reason],
    ),
  );

/** `result` for whoever waits for the run. The process that ran it told of a defect, so the one that waits does not tell of it again. */
const toldResult = <A, E>(
  result: Workflow.Result<A, E>,
  mark = asTold<E>,
): Workflow.Result<A, E> =>
  result._tag === "Complete" && Exit.isFailure(result.exit)
    ? new Workflow.Complete({
        exit: Exit.failCause(toldDefects(result.exit.cause, mark)),
      })
    : result;

/**
 * The rows of the engine's state, which the dashboard reads for its Workflows
 * view. `workflowEngine` provides it beside the engine; `Brick.App()` reads it from
 * the app's runtime. The keys are the engine's own, so it is read with
 * `workflowRuns` only.
 */
export class WorkflowState extends Context.Service<
  WorkflowState,
  {
    readonly get: (key: string) => Effect.Effect<string | undefined>;
    readonly list: (
      prefix: string,
    ) => Effect.Effect<readonly { key: string; value: string }[]>;
  }
>()("@brickkit/core/WorkflowState") {}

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

const DAY = 86_400_000;

/** What `workflowEngine` takes besides the database. */
export interface WorkflowEngineOptions {
  /**
   * How long finished runs are kept, and how often the sweep that deletes the
   * older ones runs. `false` keeps them for ever. A run's activity results,
   * deferreds and clocks go with it. Defaults: `doneDays` 7, `failedDays` 30,
   * `intervalMs` one hour.
   */
  readonly retention?:
    | false
    | {
        readonly doneDays?: number;
        readonly failedDays?: number;
        readonly intervalMs?: number;
      };
  /**
   * How long a process holds the runs it started, in milliseconds. It renews
   * them every third of this while it lives; the runs of a process that died are
   * taken by another once this has passed. Default 30000. Keep it far above the
   * clock difference between your processes.
   */
  readonly leaseMs?: number;
}

/**
 * A workflow engine that keeps its state in the app's database, so a run
 * survives a restart. It runs workflows as the in-memory engine of
 * `effect/workflow` does, and writes through what a restart needs:
 *
 * - each execution with its payload, until it finishes, and then its result;
 * - the result of each activity attempt that finished;
 * - each durable deferred that completed;
 * - the wake time of each durable clock.
 *
 * A run ends `done`, or `failed` when it fails (its handler fails or dies, or an
 * activity's retries run out and the failure escapes). The `status` column and
 * the run's value hold which, and the cause.
 *
 * One process runs a run at a time. A process takes a run by writing its own
 * `owner` and a `lease_until` on it, and renews that while the run lives; other
 * processes leave it alone. When a workflow registers (its `toLayer`), and then
 * on every renewal, the process takes the unfinished runs of its workflows that
 * nobody holds: ones a process released when it stopped, or whose lease ran out
 * because it died. They replay, reading the saved results, so an activity that
 * finished does not run twice; a durable clock sleeps only what was left. Run
 * workflows only in the processes that should run them: a process that does not
 * register a workflow never takes its runs.
 *
 * Finished runs are deleted by a periodic sweep: see `retention`.
 *
 * It creates the `brick_workflow_state` table on first use, and adds the columns
 * it needs to one an older version made. Put it in the app's `layer`, with the
 * workflows' `toLayer` layers provided by it.
 *
 * @example
 * const engine = workflowEngine(database, { retention: { doneDays: 3 } });
 * Brick.App({ services, layer: Layer.mergeAll(engine, Layer.provide(OrderFlow.toLayer(run), engine)) });
 */
export function workflowEngine<TClient = never>(
  database: DatabaseHandle<any, any, TClient>,
  options: WorkflowEngineOptions = {},
): Layer.Layer<WorkflowEngine.WorkflowEngine, SqlError, TClient> {
  useFeature("workflows");
  if (isSqliteFile(database)) engineSqliteFiles.add(database.name);
  const leaseMs = options.leaseMs ?? 30_000;
  const retention =
    options.retention === false
      ? undefined
      : {
          doneDays: options.retention?.doneDays ?? 7,
          failedDays: options.retention?.failedDays ?? 30,
          intervalMs: options.retention?.intervalMs ?? 3_600_000,
        };
  const build = Effect.gen(function* () {
    const db = yield* database.Database;
    const store = makeStore(database, db);
    yield* store.ensure();
    const scope = yield* Effect.scope;
    // An `api` process does not look for runs to take, backfill or sweep; it keeps its own runs going.
    const takesRuns =
      Option.getOrElse(
        yield* Effect.serviceOption(ProcessRole),
        () => "all",
      ) !== "api";
    // Names the process in the `owner` column of the runs it holds.
    const owner = randomUUID();
    yield* Effect.addFinalizer(() => Effect.ignoreCause(store.release(owner)));

    const executionKey = (name: string, id: string) =>
      `execution/${name}/${id}`;
    const activityKey = (id: string, name: string, attempt: number) =>
      `activity/${id}/${name}/${attempt}`;
    const activityAtKey = (id: string, name: string, attempt: number) =>
      `activity-at/${id}/${name}/${attempt}`;
    const deferredKey = (id: string, name: string) => `deferred/${id}/${name}`;
    const clockKey = (id: string, name: string) => `clock/${id}/${name}`;
    // Durable deferreds of the runs this process runs that it has seen saved, by run: only a new one can wake a suspended run. A run's go when it ends or is lost.
    const seenDeferreds = new Map<string, Set<string>>();
    const sawDeferred = (key: string) => {
      const runId = runIdOf(key)!;
      const state = executions.get(runId);
      if (!state || state.finished) return;
      const seen = seenDeferreds.get(runId) ?? new Set<string>();
      seenDeferreds.set(runId, seen);
      seen.add(key);
    };
    const sleepKey = (id: string, name: string, attempt: number) =>
      `sleep/${id}/${name}/${attempt}`;

    /** When a sleep ends. Saved on its first attempt, so a replay after a restart sleeps only what was left. */
    const wakeTime = (key: string, duration: Duration.Duration) =>
      Effect.gen(function* () {
        const saved = yield* store.get(key);
        if (saved !== undefined) return Number(saved);
        const wakeAt = Date.now() + Duration.toMillis(duration);
        yield* store.set(key, String(wakeAt));
        return wakeAt;
      });

    /**
     * `DurableClock.sleep` of at most 60 seconds is an in-memory sleep inside an
     * activity named `DurableClock/<name>`.
     */
    const resumableSleep = (key: string) =>
      Effect.updateService(Clock.Clock, (clock) =>
        Object.create(clock, {
          sleep: {
            value: (duration: Duration.Duration) =>
              Effect.gen(function* () {
                const wakeAt = yield* wakeTime(key, duration);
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
      /** The run ended: the lease is let go and the row says how. */
      finished: boolean;
    };
    const executions = new Map<string, ExecutionState>();
    const activities = new Map<string, { exit: Exit.Exit<Run> | undefined }>();
    const deferredState = WorkflowEngine.makeDeferredState();
    const deferredResults = new Map<string, Exit.Exit<any, any>>();
    /** Drops a run that leaves this process, with what it cached, so a later run of the same id reads the store. */
    const forget = (executionId: string) => {
      executions.delete(executionId);
      const prefix = `${executionId}/`;
      for (const cache of [activities, deferredResults])
        for (const key of cache.keys())
          if (key.startsWith(prefix)) cache.delete(key);
    };
    const clocks = yield* FiberMap.make<string>();
    const runSetup = Semaphore.makeUnsafe(1);
    // Runs that ended here whose end the database refused, with the write to try again.
    const unsaved = new Map<string, Effect.Effect<void>>();
    // Child runs another process holds that a parent here waits for: the parent is suspended, and woken once the child's result is saved.
    const awaitedElsewhere = new Map<
      string,
      { name: string; parents: Set<string> }
    >();
    // Runs this process lost to another, with the `done` of each state that was lost: the turn completes them (see `settleLost`).
    const lost = new Map<
      string,
      { name: string; dones: Deferred.Deferred<void>[] }
    >();
    // Wall-clock time, like a run's own; a step ending in the same millisecond as the last one is stamped later.
    let lastStamp = 0;
    const stamp = () => (lastStamp = Math.max(Date.now(), lastStamp + 0.001));

    /**
     * Ends the execution, `failed` when its result is a failure, with the result,
     * which `poll` reads from the moment it is written, and the cause.
     */
    const finish = (name: string, executionId: string, result: Run) =>
      Effect.flatMap(store.get(executionKey(name, executionId)), (row) =>
        row === undefined
          ? Effect.void
          : Effect.flatMap(encodeResult(result), (saved) => {
              const failed =
                result._tag === "Complete" && Exit.isFailure(result.exit);
              const at = Date.now();
              return Effect.asVoid(
                store.finish(
                  executionKey(name, executionId),
                  JSON.stringify({
                    ...JSON.parse(row),
                    done: true,
                    ...(failed && {
                      failed: true,
                      error: prettyCause(
                        (result.exit as Exit.Failure<unknown, unknown>).cause,
                      ).slice(0, 4000),
                    }),
                    result: saved,
                    completedAt: at,
                  }),
                  failed ? "failed" : "done",
                  at,
                ),
              );
            }),
      );

    /** The result of an execution that finished before this process started, if it did. */
    const saved = (name: string, executionId: string) =>
      Effect.gen(function* () {
        const row = yield* store.get(executionKey(name, executionId));
        const { result } = row ? JSON.parse(row) : ({} as { result?: string });
        return result === undefined
          ? Option.none<Run>()
          : Option.some(toldResult(yield* decodeResult(result), asStored));
      });

    /** Whether a run has its result, or no row any more. */
    const ended = (name: string, executionId: string) =>
      Effect.map(
        store.get(executionKey(name, executionId)),
        (row) => row === undefined || JSON.parse(row).result !== undefined,
      );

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
        state.fiber = yield* asRun(
          state.execute(state.payload, state.instance.executionId),
        ).pipe(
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
            // With `CaptureDefects` off, a defect ends the fiber and is no result.
            const ended =
              Exit.isSuccess(exit) && exit.value._tag === "Complete"
                ? exit.value.exit
                : exit;
            const name = instance.workflow._tag;
            /** A typed failure is a result of the workflow, which it declares. `registerWorkflow` tells of its own. */
            const crash = (cause: Cause.Cause<unknown> | undefined) =>
              cause && Cause.hasDies(cause) && !isRegistered(name)
                ? tell(
                    `[Brick] Workflow '${name}' failed`,
                    Cause.fromReasons(cause.reasons.filter(Cause.isDieReason)),
                    {
                      place: "workflow",
                      name,
                    },
                  )
                : Effect.void;
            // With `SuspendOnFailure`, it waits with its failure.
            if (Exit.isSuccess(exit) && exit.value._tag === "Suspended")
              return crash(exit.value.cause);
            const close = Effect.andThen(
              crash(Exit.isFailure(ended) ? ended.cause : undefined),
              Scope.close(executionScope, Exit.void),
            );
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
                Effect.suspend(() => {
                  // Before the write: the renewal must not take a run that is ending for one that was lost.
                  state.finished = true;
                  seenDeferreds.delete(instance.executionId);
                  const write = finish(
                    instance.workflow._tag,
                    instance.executionId,
                    exit.value,
                  );
                  // The run has its result: if the row cannot take it now, it is written at a later turn, and the lease is renewed until then.
                  return write.pipe(
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause)
                        ? Effect.failCause(cause)
                        : Effect.andThen(
                            Effect.sync(() =>
                              unsaved.set(instance.executionId, write),
                            ),
                            logLineOf(
                              "error",
                              `[Brick] Workflow run ${instance.executionId} ended, but its end could not be saved; trying again:`,
                              prettyCause(cause),
                            ),
                          ),
                    ),
                  );
                }),
              ),
              Effect.andThen(Deferred.succeed(state.done, void 0)),
              // Its row has the result: a later start, poll or wait reads that, as for a run another process ran. A run whose end is not saved yet stays until `saveUnsaved` writes it.
              Effect.andThen(
                Effect.sync(() => {
                  if (
                    !unsaved.has(instance.executionId) &&
                    executions.get(instance.executionId) === state
                  )
                    forget(instance.executionId);
                }),
              ),
              Effect.ensuring(Effect.withFiber(wakeParents)),
            );
          }),
          Effect.map((result) => toldResult(result)),
          Effect.catchCause((cause) => Effect.failCause(toldDefects(cause))),
          Effect.forkIn(entry.scope),
        ) as Effect.Effect<Fiber.Fiber<Run>>;
      }, runSetup.withPermits(1));

    /**
     * What a start that did not take the run waits for: its result, once the
     * process that holds it has finished it, or its state here, if this process
     * takes it over meanwhile. A parent run does not wait: it suspends, and is
     * woken when the result is there (see `awaitedElsewhere`).
     */
    const held = (name: string, executionId: string, parentId?: string) =>
      Effect.gen(function* () {
        for (let delay = 20; ; delay = Math.min(delay * 2, 500)) {
          const state = executions.get(executionId);
          if (state?.fiber) return { state } as const;
          const row = yield* store.get(executionKey(name, executionId));
          if (row === undefined)
            return yield* Effect.die(
              new Error(`Workflow run "${executionId}" was deleted`),
            );
          const { result } = JSON.parse(row) as { result?: string };
          if (result !== undefined)
            return {
              result: toldResult(yield* decodeResult(result), asStored),
            } as const;
          if (parentId !== undefined) {
            const waiting = awaitedElsewhere.get(executionId);
            if (waiting) waiting.parents.add(parentId);
            else
              awaitedElsewhere.set(executionId, {
                name,
                parents: new Set([parentId]),
              });
            return { result: new Workflow.Suspended({}) } as const;
          }
          yield* Effect.sleep(delay);
        }
      });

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
          const now = Date.now();
          const mine =
            (yield* store.begin(
              key,
              JSON.stringify({
                payload: options.payload,
                done: false,
                startedAt: now,
              }),
              owner,
              now + leaseMs,
              // The starting run, detached or not: retention keeps this run for its replay (`parentId` is what wakes and links).
              options.parent?.executionId,
            )) || (yield* store.claim(key, owner, now, now + leaseMs));
          if (!mine) {
            // Finished, or run by another process (or by this one, a moment ago).
            if (options.discard) return;
            const found = yield* held(
              workflow._tag,
              options.executionId,
              parentId,
            );
            if ("result" in found) return found.result as any;
            state = found.state;
          } else {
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
              finished: false,
              parents: new Set(parentId === undefined ? [] : [parentId]),
            };
            executions.set(options.executionId, state);
            yield* resume(options.executionId, "explicit");
          }
        } else if (parentId !== undefined) {
          state.parents.add(parentId);
        }
        if (options.discard) return;
        for (;;) {
          const instance = state.instance;
          const exit = yield* Fiber.await(state.fiber!);
          if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
            if (instance.suspended) return new Workflow.Suspended({}) as any;
            // The run was lost to another process (see `renew`), not interrupted: wait for its result as for a run held elsewhere.
            if (executions.get(options.executionId) !== state) {
              const found = yield* held(
                workflow._tag,
                options.executionId,
                parentId,
              );
              if ("result" in found) return found.result as any;
              state = found.state;
              continue;
            }
          }
          return (yield* exit) as any;
        }
      });

    /** Takes the unfinished runs of the registered workflows that no process holds, and runs them. */
    const recover = Effect.gen(function* () {
      const prefix = "execution/";
      for (const { key, value } of yield* store.unheld(Date.now())) {
        const rest = key.slice(prefix.length);
        const slash = rest.lastIndexOf("/");
        const entry = workflows.get(rest.slice(0, slash));
        const executionId = rest.slice(slash + 1);
        // One that this process holds has its lease renewed first, so it is not unheld for long.
        if (!entry || executions.has(executionId)) continue;
        yield* start(entry.workflow, {
          executionId,
          payload: (JSON.parse(value) as { payload: object }).payload,
          discard: true,
        });
      }
    });

    /** Extends the leases this process holds. A run it no longer holds was taken by another process, which found its lease run out: stop running it here. */
    const renew = Effect.gen(function* () {
      // Only runs that were here before the renewal: one started meanwhile is not in `kept`, and is not lost.
      const before = [...executions.keys()];
      const kept = yield* store.renew(owner, Date.now() + leaseMs);
      for (const executionId of before) {
        const state = executions.get(executionId);
        if (
          !state ||
          state.finished ||
          kept.has(executionKey(state.instance.workflow._tag, executionId))
        )
          continue;
        forget(executionId);
        seenDeferreds.delete(executionId);
        yield* logLineOf(
          "warn",
          `[Brick] Workflow run ${executionId} was taken by another process: its lease ran out here.`,
        );
        if (state.fiber) yield* Fiber.interrupt(state.fiber);
        // `awaitComplete` waits on `done`: `settleLost` completes it once the run has its result, wherever it ran.
        const waiting = lost.get(executionId);
        if (waiting) waiting.dones.push(state.done);
        else
          lost.set(executionId, {
            name: state.instance.workflow._tag,
            dones: [state.done],
          });
      }
    });

    /** Completes the `done` of the lost runs that have ended, here or in the process that took them: one read of each per turn, and none for a run this process took back. */
    const settleLost = Effect.gen(function* () {
      for (const [executionId, { name, dones }] of lost) {
        const here = executions.get(executionId);
        if (here && !here.finished) continue;
        if (!here && !(yield* ended(name, executionId))) continue;
        lost.delete(executionId);
        for (const done of dones) yield* Deferred.succeed(done, void 0);
      }
    });

    /** Writes the end of the runs whose write failed. */
    const saveUnsaved = Effect.gen(function* () {
      for (const [executionId, write] of unsaved) {
        const exit = yield* Effect.exit(write);
        if (Exit.isSuccess(exit)) {
          unsaved.delete(executionId);
          if (executions.get(executionId)?.finished) forget(executionId);
        } else if (Cause.hasInterruptsOnly(exit.cause))
          return yield* Effect.failCause(exit.cause);
      }
    });

    /**
     * A durable deferred another process completed was saved, but only the
     * process that holds a suspended run can wake it: look for those. A parent
     * suspended on a child another process runs is woken when the child ends.
     */
    const wake = Effect.gen(function* () {
      for (const [executionId, { name, parents }] of awaitedElsewhere) {
        if (!(yield* ended(name, executionId))) continue;
        awaitedElsewhere.delete(executionId);
        for (const parent of parents)
          yield* Effect.forkIn(resume(parent, "automatic"), scope);
      }
      const suspended = [...executions]
        .filter(([, state]) => {
          const exit = state.fiber?.pollUnsafe();
          return (
            !state.finished &&
            exit?._tag === "Success" &&
            exit.value._tag === "Suspended"
          );
        })
        .map(([executionId]) => executionId);
      for (let i = 0; i < suspended.length; i += 200)
        for (const key of yield* store.deferreds(suspended.slice(i, i + 200))) {
          if (seenDeferreds.get(runIdOf(key)!)?.has(key)) continue;
          sawDeferred(key);
          yield* resume(runIdOf(key)!, "automatic");
        }
    });

    /** Deletes the runs that ended before the retention allows. */
    const sweep = Effect.gen(function* () {
      if (!retention) return;
      for (const [status, days] of [
        ["done", retention.doneDays],
        ["failed", retention.failedDays],
      ] as const)
        for (;;) {
          const ids = yield* store.endedBefore(
            status,
            Date.now() - days * DAY,
            500,
          );
          if (ids.length === 0) break;
          yield* store.remove(ids);
          // SQLite runs each statement on this thread: let the renewal and the rest of the process in between batches.
          yield* Effect.yieldNow;
        }
    });

    // A failure or a defect of one step is logged: it must not stop the steps after it, or the next turn.
    const guarded = (what: string, effect: Effect.Effect<void>) =>
      Effect.catchCause(effect, (cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : logLineOf(
              "error",
              `[Brick] Workflow engine ${what} failed:`,
              prettyCause(cause),
            ),
      );
    let lastSweep = 0;
    const turn = Effect.gen(function* () {
      yield* guarded("saving the end of runs", saveUnsaved);
      if (takesRuns) yield* guarded("backfill", store.backfill);
      if (takesRuns) yield* guarded("recovery", recover);
      yield* guarded("deferred check", wake);
      yield* guarded("lost runs", settleLost);
      if (takesRuns && Date.now() - lastSweep >= (retention?.intervalMs ?? 0)) {
        lastSweep = Date.now();
        yield* guarded("retention sweep", sweep);
      }
    });
    let maintaining = false;
    /** What a process does once it runs workflows: take what is free now, and go on renewing, taking and sweeping. A process that registers none never starts it. An `api` process does not take runs, backfill or sweep: it renews, saves and wakes the runs it holds. */
    const maintain = Effect.gen(function* () {
      if (takesRuns) yield* recover;
      if (maintaining) return;
      maintaining = true;
      const every = Schedule.spaced(Math.max(10, Math.floor(leaseMs / 3)));
      // Leases and retention are in real time (`Date.now()`), so the pauses are too, also where a test provides a TestClock: moving that by a day would else run thousands of turns. A turn keeps the caller's clock, for the runs it takes.
      const clock = yield* Clock.Clock;
      const poll = (tick: Effect.Effect<void>) =>
        pollUnref(Effect.provideService(tick, Clock.Clock, clock), every).pipe(
          Effect.provideService(Clock.Clock, liveClock),
          Effect.forkIn(scope),
        );
      // Renewal has a loop of its own: a long recovery or sweep must not delay it past the lease.
      yield* poll(guarded("lease renewal", renew));
      yield* poll(turn);
    });

    const engine: WorkflowEngine.WorkflowEngine["Service"] =
      WorkflowEngine.makeUnsafe({
        register: Effect.fnUntraced(function* (workflow, execute) {
          workflows.set(workflow._tag, {
            workflow,
            execute,
            scope: yield* Effect.scope,
          });
          yield* maintain;
        }),
        execute: start as never,
        awaitComplete: (workflow, executionId) =>
          Effect.suspend(() => {
            const state = executions.get(executionId);
            if (state) return Deferred.await(state.done);
            // Not here: a run that ended here is gone from memory, and one another process holds has no result yet (the caller's retry schedule covers that).
            return saved(workflow._tag, executionId).pipe(
              Effect.flatMap((result) =>
                Option.isSome(result) ? Effect.void : Effect.never,
              ),
            );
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
                        activityAtKey(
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
            // A run that ended is saving its end inside its fiber: once the row has the result, answer from it.
            if (!exit)
              return state.finished
                ? saved(workflow._tag, executionId)
                : Effect.succeedNone;
            return exit._tag === "Success"
              ? Effect.succeedSome(exit.value)
              : Effect.failCause(
                  Cause.hasDies(exit.cause)
                    ? asTold(Cause.die(exit.cause))
                    : Cause.die(exit.cause),
                );
          }),
        deferredResult: Effect.fnUntraced(function* (deferred) {
          const instance = yield* WorkflowEngine.WorkflowInstance;
          const id = `${instance.executionId}/${deferred.name}`;
          const known = deferredResults.get(id);
          if (known) return Option.some(known);
          const key = deferredKey(instance.executionId, deferred.name);
          const saved = yield* store.get(key);
          if (saved === undefined) return Option.none();
          sawDeferred(key);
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
            sawDeferred(deferredKey(options.executionId, options.deferredName));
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
            const wakeAt = yield* wakeTime(key, options.clock.duration);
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
