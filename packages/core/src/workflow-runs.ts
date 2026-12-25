import { Cause, Effect, Exit } from "effect";
import { decodeResult, type WorkflowState } from "./workflows";
import { prettyCause } from "./validation-issues";
import { compareText } from "./compare-text";

/** Where a run is: still going, finished with a result, or finished with an error. */
export type RunStatus = "running" | "completed" | "failed";

export interface RunError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
}

/** A run as the dashboard's Workflows list shows it. Times are epoch milliseconds. */
export interface RunSummary {
  readonly id: string;
  readonly workflow: string;
  readonly status: RunStatus;
  readonly startedAt: number;
  /** When it ended; absent while it runs. */
  readonly completedAt?: number;
  /** Why a failed run failed, without the stack. */
  readonly error?: Omit<RunError, "stack">;
}

/** One try of one activity. */
export interface RunAttempt {
  readonly name: string;
  readonly attempt: number;
  readonly status: "completed" | "failed";
  readonly result?: unknown;
  readonly error?: RunError;
  readonly startedAt: number;
  readonly completedAt: number;
}

export interface RunDeferred {
  readonly name: string;
  readonly status: "completed" | "failed";
  readonly result?: unknown;
  readonly error?: RunError;
}

export interface RunClock {
  readonly name: string;
  /** When it wakes the run, epoch milliseconds. */
  readonly wakeAt: number;
}

export interface RunDetail extends Omit<RunSummary, "error"> {
  readonly payload: unknown;
  /** What the workflow returned, once it has. */
  readonly result?: unknown;
  readonly error?: RunError;
  /** In the order they finished. */
  readonly activities: readonly RunAttempt[];
  /** The deferreds that have been completed. */
  readonly deferreds: readonly RunDeferred[];
  readonly clocks: readonly RunClock[];
}

export interface RunPage {
  readonly runs: readonly RunSummary[];
  /** Every workflow that has a run, whatever the filter, for a filter's choices. */
  readonly workflows: readonly string[];
  /** Pass it back for the next page; `null` on the last. */
  readonly cursor: string | null;
}

export interface RunListOptions {
  readonly workflow?: string;
  readonly status?: RunStatus;
  readonly cursor?: string;
  /** Default 50, at most 500. */
  readonly limit?: number;
}

/**
 * What the dashboard's Workflows view reads of a `workflowEngine`: its runs,
 * newest first, and one run with what happened in it. Read-only.
 */
export interface WorkflowRuns {
  list(options?: RunListOptions): Promise<RunPage>;
  /** `undefined` when there is no such run. */
  get(id: string): Promise<RunDetail | undefined>;
}

const DEFAULT_RUN_LIMIT = 50;
const MAX_RUN_LIMIT = 500;

type Row = {
  payload: unknown;
  done: boolean;
  result?: string;
  startedAt?: number;
  completedAt?: number;
};

const failure = (cause: Cause.Cause<unknown>): RunError => {
  const error = Cause.squash(cause);
  // It was saved as text, which may quote the value, and without what the schema expected.
  const { name, _tag } = (error ?? {}) as { name?: unknown; _tag?: unknown };
  if (name === "SchemaError" || _tag === "SchemaError")
    return {
      name: "SchemaError",
      message:
        "A schema refused a value. The text is not shown, since it may hold the value",
    };
  return {
    name: error instanceof Error ? error.name : "Error",
    message:
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : prettyCause(cause),
    ...(error instanceof Error && error.stack && { stack: error.stack }),
  };
};

/**
 * The outcome of a finished execution, activity or deferred: its value, or its
 * error. A value saved as `null` is left out: without a `success` schema the
 * engine saves `void` that way, whatever the step returned.
 */
const outcome = (text: string) =>
  Effect.map(decodeResult(text), (result) =>
    result._tag === "Complete" && Exit.isSuccess(result.exit)
      ? ({
          status: "completed",
          ...(result.exit.value !== null && { result: result.exit.value }),
        } as const)
      : ({
          status: "failed",
          error: failure(
            result._tag === "Complete" && Exit.isFailure(result.exit)
              ? result.exit.cause
              : Cause.fail("The workflow suspended"),
          ),
        } as const),
  );

/** The part of `key` after `prefix`, split at its last slash: an activity's name may hold slashes, its attempt does not. */
const lastSlash = (key: string, prefix: string) => {
  const rest = key.slice(prefix.length);
  const slash = rest.lastIndexOf("/");
  return [rest.slice(0, slash), rest.slice(slash + 1)] as const;
};

/**
 * Read the runs of a `workflowEngine` from its state. A run is an execution;
 * an activity attempt is one result under it.
 *
 * Times are what the engine writes: when an execution started and ended, and
 * when each activity attempt finished. An attempt's start is taken to be when
 * the one before it finished, and rows written before the engine kept times
 * show the epoch.
 *
 * @param state - What `workflowEngine` provides: its rows.
 * @param run - Runs an Effect against the app's runtime.
 */
export function workflowRuns(
  state: WorkflowState["Service"],
  run: <A>(effect: Effect.Effect<A>) => Promise<A>,
): WorkflowRuns {
  const executions = Effect.map(state.list("execution/"), (rows) =>
    rows.map(({ key, value }) => {
      // An execution id is a hash, so it has no slash; a workflow's name may.
      const [workflow, id] = lastSlash(key, "execution/");
      return { workflow, id, row: JSON.parse(value) as Row };
    }),
  );
  type Execution = Effect.Success<typeof executions>[number];

  /** How a finished execution ended; `undefined` while it runs. */
  const ended = ({ row }: Execution) =>
    row.done && row.result !== undefined
      ? outcome(row.result)
      : Effect.succeed(undefined);
  type Ended = Effect.Success<ReturnType<typeof ended>>;

  const head = ({ workflow, id, row }: Execution, done: Ended) => ({
    id,
    workflow,
    status: done?.status ?? ("running" as const),
    startedAt: row.startedAt ?? 0,
    ...(row.done && { completedAt: row.completedAt ?? 0 }),
  });

  const summarize = (item: Execution) =>
    Effect.map(ended(item), (done): RunSummary => ({
      ...head(item, done),
      ...(done?.error && {
        error: { name: done.error.name, message: done.error.message },
      }),
    }));

  /** The attempts of an execution's activities, in the order they finished. */
  const attempts = (id: string, started: number) =>
    Effect.gen(function* () {
      const prefix = `activity/${id}/`;
      const times = new Map(
        (yield* state.list(`activity-at/${id}/`)).map(({ key, value }) => [
          key.slice("activity-at/".length),
          Number(value),
        ]),
      );
      const rows = yield* state.list(prefix);
      const found = yield* Effect.forEach(rows, ({ key, value }) =>
        Effect.map(outcome(value), (result) => {
          const [name, attempt] = lastSlash(key, prefix);
          return {
            name,
            attempt: Number(attempt),
            completedAt: times.get(key.slice("activity/".length)) ?? 0,
            ...result,
          };
        }),
      );
      found.sort(
        (a, b) =>
          a.completedAt - b.completedAt ||
          compareText(a.name, b.name) ||
          a.attempt - b.attempt,
      );
      let previous = started;
      return found.map((item): RunAttempt => {
        // The engine stamps a step that ends in the same millisecond as the last a fraction later, to keep the order; the view shows whole milliseconds.
        const completedAt = Math.floor(item.completedAt);
        const startedAt = Math.min(previous, completedAt || previous);
        previous = Math.max(previous, completedAt);
        return { ...item, completedAt, startedAt };
      });
    });

  const deferreds = (id: string) =>
    Effect.gen(function* () {
      const prefix = `deferred/${id}/`;
      const rows = yield* state.list(prefix);
      return yield* Effect.forEach(rows, ({ key, value }) =>
        Effect.map(outcome(value), (result): RunDeferred => ({
          name: key.slice(prefix.length),
          ...result,
        })),
      );
    });

  const clocks = (id: string) =>
    Effect.map(state.list(`clock/${id}/`), (rows) =>
      rows.map(({ key, value }): RunClock => ({
        name: key.slice(`clock/${id}/`.length),
        wakeAt: Number(value),
      })),
    );

  const newestFirst = (a: Execution, b: Execution) =>
    (b.row.startedAt ?? 0) - (a.row.startedAt ?? 0) || compareText(a.id, b.id);

  return {
    list: ({ workflow, status, cursor, limit = DEFAULT_RUN_LIMIT } = {}) =>
      run(
        Effect.gen(function* () {
          const all = yield* executions;
          const named = all
            .filter((item) => !workflow || item.workflow === workflow)
            .sort(newestFirst);
          const start = Number(cursor ?? 0) || 0;
          const end = start + Math.min(Math.max(limit, 1), MAX_RUN_LIMIT);
          // A status needs every run's outcome; without one, only the page's.
          const matching = status
            ? (yield* Effect.forEach(named, summarize)).filter(
                (item) => item.status === status,
              )
            : named;
          const page = matching.slice(start, end);
          return {
            runs: status
              ? (page as RunSummary[])
              : yield* Effect.forEach(page as Execution[], summarize),
            workflows: [...new Set(all.map((item) => item.workflow))].sort(),
            cursor: end < matching.length ? String(end) : null,
          };
        }),
      ),
    get: (id) =>
      run(
        Effect.gen(function* () {
          const found = (yield* executions).find((item) => item.id === id);
          if (!found) return undefined;
          const done = yield* ended(found);
          return {
            ...head(found, done),
            payload: found.row.payload,
            ...(done &&
              ("result" in done
                ? { result: done.result }
                : { error: done.error })),
            activities: yield* attempts(id, found.row.startedAt ?? 0),
            deferreds: yield* deferreds(id),
            clocks: yield* clocks(id),
          };
        }),
      ),
  };
}
