import { Cause, Effect, Exit } from "effect";
import { decodeResult, type WorkflowState } from "./workflows";

/**
 * What the dashboard's Workflows view reads of a Workflow SDK `World`, made from
 * `workflowEngine`'s state. Read-only: the view lists runs, shows one with its
 * steps (an activity attempt is a step) and its events, and follows it as it
 * goes. Cancelling, replaying and waking a run, and hooks and streams, are not
 * offered, so those are empty or refused.
 */
export interface WorkflowWorld {
  readonly runs: {
    list(
      options?: ListOptions & { workflowName?: string; status?: string },
    ): Promise<Page<Run>>;
    get(runId: string, options?: Resolve): Promise<Run>;
  };
  readonly steps: {
    get(runId: string, stepId: string, options?: Resolve): Promise<Step>;
  };
  readonly events: {
    list(options: ListOptions & { runId: string }): Promise<Page<WorldEvent>>;
    get(runId: string, eventId: string, options?: Resolve): Promise<WorldEvent>;
    listByCorrelationId(
      options: ListOptions & { correlationId: string; runId?: string },
    ): Promise<Page<WorldEvent>>;
  };
  readonly hooks: {
    list(options?: ListOptions): Promise<Page<never>>;
    get(hookId: string): Promise<never>;
  };
  readonly streams: {
    list(runId: string): Promise<string[]>;
    getChunks(
      runId: string,
      name: string,
    ): Promise<Page<never> & { done: true }>;
  };
}

interface Resolve {
  resolveData?: "none" | "all";
}
interface ListOptions extends Resolve {
  pagination?: {
    cursor?: string;
    limit?: number;
    sortOrder?: "asc" | "desc";
  };
}
interface Page<T> {
  data: T[];
  cursor: string | null;
  hasMore: boolean;
}

type Status = "running" | "completed" | "failed";
interface Run {
  runId: string;
  status: Status;
  deploymentId: string;
  workflowName: string;
  input?: unknown;
  output?: unknown;
  error?: unknown;
  attributes: Record<string, string>;
  createdAt: Date;
  updatedAt: Date;
  startedAt: Date;
  completedAt?: Date;
}
interface Step {
  runId: string;
  stepId: string;
  stepName: string;
  status: "completed" | "failed";
  output?: unknown;
  error?: unknown;
  attempt: number;
  createdAt: Date;
  updatedAt: Date;
  startedAt: Date;
  completedAt: Date;
}
interface WorldEvent {
  eventId: string;
  runId: string;
  eventType: string;
  correlationId?: string;
  eventData?: Record<string, unknown>;
  createdAt: Date;
}

type Row = {
  payload: unknown;
  done: boolean;
  result?: string;
  startedAt?: number;
  completedAt?: number;
};

/**
 * A value as the inspector's page reads it. It treats an array as devalue's
 * flat form, so an array is sent as that, and any other value as it is.
 */
function display(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const flat: unknown[] = [];
  const add = (item: unknown): number => {
    const index = flat.length;
    flat.push(undefined);
    flat[index] = Array.isArray(item)
      ? item.map(add)
      : item && typeof item === "object"
        ? Object.fromEntries(
            Object.entries(item).map(([key, entry]) => [key, add(entry)]),
          )
        : item;
    return index;
  };
  add(value);
  return flat;
}

const failure = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return {
    name: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : Cause.pretty(cause),
    ...(error instanceof Error && error.stack && { stack: error.stack }),
  };
};

/** The outcome of a finished execution or activity: its output, or its error. */
const outcome = (text: string) =>
  Effect.map(decodeResult(text), (result) =>
    result._tag === "Complete" && Exit.isSuccess(result.exit)
      ? ({ status: "completed", output: display(result.exit.value) } as const)
      : ({
          status: "failed",
          error: failure(
            result._tag === "Complete" && Exit.isFailure(result.exit)
              ? result.exit.cause
              : Cause.fail("The workflow suspended"),
          ),
        } as const),
  );

/**
 * The Workflow SDK names a workflow `workflow//<module>//<name>`, and the
 * inspector shows `?` for a name that is not in that form, so an Effect
 * workflow is presented as one in the module `effect`.
 */
const machineName = (name: string) => `workflow//effect//${name}`;

const stepIdOf = (name: string, attempt: number) => `${name}:${attempt}`;

/** Pages `items` (already in ascending order) by an offset cursor. */
function paginate<T>(items: T[], options: ListOptions = {}): Page<T> {
  const { cursor, limit = 100, sortOrder = "desc" } = options.pagination ?? {};
  const ordered = sortOrder === "asc" ? items : [...items].reverse();
  const start = Number(cursor ?? 0);
  const end = start + limit;
  return {
    data: ordered.slice(start, end),
    cursor: end < ordered.length ? String(end) : null,
    hasMore: end < ordered.length,
  };
}

/**
 * Present the state of a `workflowEngine` as the part of a Workflow SDK world
 * the dashboard's Workflows view calls. A run is an execution, a step is one
 * attempt of an activity, and the events (`run_created`, `step_completed` and
 * the like) are made from both, in the order things finished.
 *
 * Times come from what the engine writes: when an execution started and ended,
 * and when each activity attempt finished. An attempt's start is taken to be
 * when the one before it finished, and rows written before the engine kept
 * times show the epoch.
 *
 * @param state - What `workflowEngine` provides: its rows.
 * @param run - Runs an Effect against the app's runtime.
 */
export function workflowWorld(
  state: WorkflowState["Service"],
  run: <A>(effect: Effect.Effect<A>) => Promise<A>,
): WorkflowWorld {
  const runOf = (key: string, value: string, prefix = "execution/") => {
    const rest = key.slice(prefix.length);
    // An execution id is a hash, so it has no slash; a workflow's name may.
    const slash = rest.lastIndexOf("/");
    return {
      name: rest.slice(0, slash),
      id: rest.slice(slash + 1),
      row: JSON.parse(value) as Row,
    };
  };

  const toRun = (name: string, id: string, row: Row, data: boolean) =>
    Effect.gen(function* () {
      const startedAt = new Date(row.startedAt ?? 0);
      const done =
        row.done && row.result !== undefined
          ? yield* outcome(row.result)
          : undefined;
      const completedAt = row.done ? new Date(row.completedAt ?? 0) : undefined;
      return {
        runId: id,
        status: done?.status ?? "running",
        deploymentId: "effect",
        workflowName: machineName(name),
        attributes: {},
        createdAt: startedAt,
        startedAt,
        updatedAt: completedAt ?? startedAt,
        ...(completedAt && { completedAt }),
        ...(data && {
          input: display(row.payload),
          ...(done &&
            ("output" in done
              ? { output: done.output }
              : { error: done.error })),
        }),
      } as Run;
    });

  const executions = Effect.map(state.list("execution/"), (rows) =>
    rows.map(({ key, value }) => runOf(key, value)),
  );

  const find = (runId: string) =>
    Effect.flatMap(executions, (all) => {
      const found = all.find((item) => item.id === runId);
      return found
        ? Effect.succeed(found)
        : Effect.die(new Error(`No workflow run "${runId}"`));
    });

  /** The attempts of an execution's activities, in the order they finished. */
  const attempts = (runId: string, started: number) =>
    Effect.gen(function* () {
      const prefix = `activity/${runId}/`;
      const times = new Map(
        (yield* state.list(`activity-at/${runId}/`)).map(({ key, value }) => [
          key.slice("activity-at/".length),
          Number(value),
        ]),
      );
      const rows = (yield* state.list(prefix)).filter(({ key }) =>
        key.startsWith(prefix),
      );
      const found = yield* Effect.forEach(rows, ({ key, value }) =>
        Effect.map(outcome(value), (result) => {
          const rest = key.slice(prefix.length);
          const slash = rest.lastIndexOf("/");
          return {
            name: rest.slice(0, slash),
            attempt: Number(rest.slice(slash + 1)),
            completedAt: times.get(key.slice("activity/".length)) ?? 0,
            ...result,
          };
        }),
      );
      found.sort(
        (a, b) =>
          a.completedAt - b.completedAt ||
          a.name.localeCompare(b.name) ||
          a.attempt - b.attempt,
      );
      let previous = started;
      return found.map((item) => {
        const startedAt = Math.min(previous, item.completedAt || previous);
        previous = Math.max(previous, item.completedAt);
        return { ...item, startedAt };
      });
    });

  type Attempt = Effect.Success<ReturnType<typeof attempts>>[number];
  const toStep = (runId: string, item: Attempt, data: boolean): Step => ({
    runId,
    stepId: stepIdOf(item.name, item.attempt),
    stepName: item.name,
    status: item.status,
    attempt: item.attempt,
    createdAt: new Date(item.startedAt),
    startedAt: new Date(item.startedAt),
    updatedAt: new Date(item.completedAt),
    completedAt: new Date(item.completedAt),
    ...(data &&
      ("output" in item ? { output: item.output } : { error: item.error })),
  });

  const eventsOf = (runId: string, data: boolean) =>
    Effect.flatMap(find(runId), (found) => eventsFrom(found, data));

  const eventsFrom = (
    { id: runId, name, row }: { id: string; name: string; row: Row },
    data: boolean,
  ) =>
    Effect.gen(function* () {
      const current = yield* toRun(name, runId, row, true);
      const events: Omit<WorldEvent, "eventId" | "runId">[] = [
        {
          eventType: "run_created",
          createdAt: current.createdAt,
          eventData: {
            deploymentId: current.deploymentId,
            workflowName: machineName(name),
            ...(data && { input: current.input }),
          },
        },
        { eventType: "run_started", createdAt: current.startedAt },
      ];
      for (const item of yield* attempts(runId, current.startedAt.getTime())) {
        const correlationId = stepIdOf(item.name, item.attempt);
        const created = new Date(item.startedAt);
        events.push(
          {
            eventType: "step_created",
            correlationId,
            createdAt: created,
            eventData: { stepName: item.name },
          },
          {
            eventType: "step_started",
            correlationId,
            createdAt: created,
            eventData: { stepName: item.name, attempt: item.attempt },
          },
          {
            eventType:
              item.status === "completed" ? "step_completed" : "step_failed",
            correlationId,
            createdAt: new Date(item.completedAt),
            eventData:
              item.status === "completed"
                ? { stepName: item.name, ...(data && { result: item.output }) }
                : {
                    stepName: item.name,
                    attempt: item.attempt,
                    ...(data && { error: item.error }),
                  },
          },
        );
      }
      if (current.status !== "running")
        events.push({
          eventType:
            current.status === "completed" ? "run_completed" : "run_failed",
          createdAt: current.completedAt!,
          eventData:
            current.status === "completed"
              ? data
                ? { output: current.output }
                : {}
              : data
                ? { error: current.error }
                : {},
        });
      // Stable: events of one time keep the order they were made in.
      return events.map((event, index) => ({
        ...event,
        eventId: `evnt_${String(index).padStart(6, "0")}`,
        runId,
      }));
    });

  const notFound = (what: string) => Promise.reject(new Error(`No ${what}`));
  const withData = (options?: Resolve) => options?.resolveData !== "none";

  return {
    runs: {
      list: (options = {}) =>
        run(
          Effect.gen(function* () {
            const all = (yield* executions).filter(
              (item) =>
                !options.workflowName ||
                machineName(item.name) === options.workflowName,
            );
            const runs = yield* Effect.forEach(all, (item) =>
              toRun(item.name, item.id, item.row, withData(options)),
            );
            const matching = runs
              .filter(
                (item) => !options.status || item.status === options.status,
              )
              .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
            return paginate(matching, options);
          }),
        ),
      get: (runId, options) =>
        run(
          Effect.flatMap(find(runId), (item) =>
            toRun(item.name, item.id, item.row, withData(options)),
          ),
        ),
    },
    steps: {
      get: (runId, stepId, options) =>
        run(
          Effect.gen(function* () {
            const { row } = yield* find(runId);
            const found = (yield* attempts(runId, row.startedAt ?? 0)).find(
              (item) => stepIdOf(item.name, item.attempt) === stepId,
            );
            return found
              ? toStep(runId, found, withData(options))
              : yield* Effect.die(new Error(`No step "${stepId}"`));
          }),
        ),
    },
    events: {
      list: (options) =>
        run(
          Effect.map(eventsOf(options.runId, withData(options)), (events) =>
            paginate(events as WorldEvent[], options),
          ),
        ),
      get: (runId, eventId, options) =>
        run(
          Effect.flatMap(eventsOf(runId, withData(options)), (events) => {
            const found = events.find((event) => event.eventId === eventId);
            return found
              ? Effect.succeed(found as WorldEvent)
              : Effect.die(new Error(`No event "${eventId}"`));
          }),
        ),
      listByCorrelationId: (options) =>
        run(
          Effect.gen(function* () {
            const found = options.runId
              ? [yield* find(options.runId)]
              : yield* executions;
            const matching: WorldEvent[] = [];
            for (const item of found)
              for (const event of yield* eventsFrom(item, withData(options)))
                if (event.correlationId === options.correlationId)
                  matching.push(event as WorldEvent);
            return paginate(matching, options);
          }),
        ),
    },
    hooks: {
      list: async () => ({ data: [], cursor: null, hasMore: false }),
      get: () => notFound("hooks: this engine has none to show"),
    },
    streams: {
      list: async () => [],
      getChunks: async () => ({
        data: [],
        cursor: null,
        hasMore: false,
        done: true,
      }),
    },
  };
}
