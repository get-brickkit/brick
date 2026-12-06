/*
 * What the Workflows view works with: the runs of an `@brickkit/effect` app's
 * workflow engine as Schemas, decoded where they arrive (`DashboardApi`), and
 * the pure text the view shows. Fetching is `queries/Workflows.ts`. The shapes
 * are the engine reader's (`workflowRuns` in `@brickkit/effect`), times in
 * epoch milliseconds.
 */
import { Query } from "@effect/ui";
import { Schema } from "effect";
import { WORKFLOW_STATUSES } from "../src/dashboard-protocol";
import type { BadgeVariant } from "./ui";

export const RunStatus = Schema.Literals(WORKFLOW_STATUSES);

const RunFailure = Schema.Struct({
  name: Schema.String,
  message: Schema.String,
  stack: Schema.optionalKey(Schema.String),
});

/** A row of the runs list. */
export const RunSummary = Schema.Struct({
  id: Schema.String,
  workflow: Schema.String,
  status: RunStatus,
  startedAt: Schema.Number,
  completedAt: Schema.optionalKey(Schema.Number),
  error: Schema.optionalKey(
    Schema.Struct({ name: Schema.String, message: Schema.String }),
  ),
});
export type RunSummary = typeof RunSummary.Type;

export const RunPage = Schema.Struct({
  runs: Schema.Array(RunSummary),
  /** Every workflow that has a run, for the filter's choices. */
  workflows: Schema.Array(Schema.String),
  cursor: Schema.NullOr(Schema.String),
});
export type RunPage = typeof RunPage.Type;

export const RunAttempt = Schema.Struct({
  name: Schema.String,
  attempt: Schema.Number,
  status: Schema.Literals(["completed", "failed"]),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(RunFailure),
  startedAt: Schema.Number,
  completedAt: Schema.Number,
});
export type RunAttempt = typeof RunAttempt.Type;

export const RunDeferred = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(["completed", "failed"]),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(RunFailure),
});

export const RunClock = Schema.Struct({
  name: Schema.String,
  wakeAt: Schema.Number,
});

/** One run with what happened in it. */
export const RunDetail = Schema.Struct({
  id: Schema.String,
  workflow: Schema.String,
  status: RunStatus,
  startedAt: Schema.Number,
  completedAt: Schema.optionalKey(Schema.Number),
  payload: Schema.optionalKey(Schema.Unknown),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(RunFailure),
  activities: Schema.Array(RunAttempt),
  deferreds: Schema.Array(RunDeferred),
  clocks: Schema.Array(RunClock),
});
export type RunDetail = typeof RunDetail.Type;

/** The tag every workflow query carries. */
export const WorkflowsTag = Query.Tag("workflows");

export const runVariant = (status: RunSummary["status"]): BadgeVariant =>
  status === "failed"
    ? "destructive"
    : status === "running"
      ? "default"
      : "secondary";

/** A value as the view prints it: JSON, indented. */
export const showJson = (value: unknown): string =>
  JSON.stringify(value, null, 2) ?? "undefined";
