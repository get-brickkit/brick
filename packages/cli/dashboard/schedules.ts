/*
 * What the Schedules view works with: the schedule list as a Schema (the
 * server's `ScheduleState` of @brickkit/core, decoded where it arrives) and the
 * pure text the view shows. Fetching is `queries/Schedules.ts`; running one is
 * the view's own Command.
 */
import { Query } from "@effect/ui";
import { Schema } from "effect";
import type * as Brick from "@brickkit/core";
import { typed } from "./schema";

export const ScheduleRunRecord = Schema.Struct({
  slot: Schema.String,
  trigger: Schema.Literals(["schedule", "manual"]),
  attempt: Schema.Number,
  startedAt: Schema.String,
  finishedAt: Schema.String,
  outcome: Schema.Literals(["succeeded", "failed", "skipped"]),
  error: Schema.optionalKey(Schema.String),
});
export type ScheduleRunRecord = typeof ScheduleRunRecord.Type;

export const ScheduleState = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["handler", "workflow"]),
  cron: Schema.optionalKey(Schema.String),
  timeZone: Schema.optionalKey(Schema.String),
  every: Schema.optionalKey(Schema.Number),
  enabled: Schema.Boolean,
  nextRunAt: Schema.NullOr(Schema.String),
  running: Schema.Boolean,
  attempts: Schema.Number,
  lastSuccessAt: Schema.NullOr(Schema.String),
  runs: Schema.Array(ScheduleRunRecord),
});
export type ScheduleState = typeof ScheduleState.Type;

// Fails to compile when the decoder and the server's type disagree.
typed<Brick.ScheduleState>()(ScheduleState);

/** The tag every schedule query carries; running one invalidates it. */
export const SchedulesTag = Query.Tag("schedules");

/**
 * What to tell the developer after asking for a run: `null` when it started,
 * otherwise why it did not.
 */
export const runNotice = (
  name: string,
  result: { readonly started: boolean },
): string | null =>
  result.started
    ? null
    : `'${name}' is running now, so it was not started again.`;
