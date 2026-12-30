// What the dashboard's Workflows view reads. The engine of `@brickkit/workflows` answers it.
import { Context, type Effect } from "effect";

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

/** The service that the engine's layer provides, for `app.workflowRuns()`. */
export class WorkflowRunSource extends Context.Service<
  WorkflowRunSource,
  {
    readonly list: (options?: RunListOptions) => Effect.Effect<RunPage>;
    readonly get: (id: string) => Effect.Effect<RunDetail | undefined>;
  }
>()("@brickkit/core/WorkflowRunSource") {}
