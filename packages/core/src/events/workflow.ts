import { Cause, Context, Effect, Layer, Schema } from "effect";
import { Workflow, WorkflowEngine } from "effect/workflow";
import type { Schedule, ScheduleRun } from "../schedules/schedule";
import type { EventDelivery, EventListener } from "./types";

/** What a run of a workflow listener starts with: the delivery, without `attempt`. */
const EventFields = {
  id: Schema.String,
  name: Schema.String,
  payload: Schema.Unknown,
  occurredAt: Schema.String,
  traceId: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  listener: Schema.String,
  deliveryId: Schema.String,
};

/** What a run of a workflow schedule starts with: the run, without `attempt`. */
const RunFields = {
  schedule: Schema.String,
  slot: Schema.String,
  trigger: Schema.Literals(["schedule", "manual"]),
  runKey: Schema.String,
};

/** Starts a durable run of a listener's or schedule's `run`, and returns once it has started. */
export interface WorkflowStarter<A> {
  readonly name: string;
  readonly start: (input: A) => Effect.Effect<void, unknown>;
}

/** Dies when the app has no `WorkflowEngine` for the listener or schedule `kind`/`name`, which runs a workflow. */
export const requireEngine = (
  kind: "Listener" | "Schedule",
  name: string,
  context: Context.Context<any>,
) =>
  Context.getOption(context, WorkflowEngine.WorkflowEngine)._tag === "None"
    ? Effect.die(
        new Error(
          `${kind === "Listener" ? "Event listener" : "Schedule"} '${name}' runs a workflow, so the app's layer needs a workflow engine: add workflowEngine(database) to \`Brick.App({ layer })\`.`,
        ),
      )
    : Effect.void;

const definitionOf = (
  kind: "Listener" | "Schedule",
  name: string,
  fields: Schema.Struct.Fields,
  key: (input: any) => string,
) =>
  Workflow.make(`Brick${kind}/${name}`, {
    payload: fields,
    idempotencyKey: key as never,
  });

/** The workflow of a `workflow: true` listener or schedule, without its run: a host that declares each one before the app runs registers it by this. */
export const workflowDefinition = (
  part: EventListener | Schedule,
): ReturnType<typeof definitionOf> =>
  "on" in part
    ? definitionOf("Listener", part.name, EventFields, listenerKey)
    : definitionOf("Schedule", part.name, RunFields, scheduleKey);
const listenerKey = (event: { deliveryId: string }) => event.deliveryId;
const scheduleKey = (run: { runKey: string }) => `schedule:${run.runKey}`;

/**
 * Registers `run` as a durable workflow on the app's `WorkflowEngine`, for the
 * listener or schedule `kind`/`name`. The run is named after `key`, so a delivery
 * or a due time that is tried again finds the run it started instead of
 * starting another. A failure of `run` ends the run as failed, with its cause,
 * and is logged: the workflow retries its own steps, not the delivery.
 *
 * @param context - The app's context, which holds the engine and what `run` needs.
 * @throws (as a defect) When the app has no `WorkflowEngine`.
 */
function register<A extends object>(
  kind: "Listener" | "Schedule",
  name: string,
  fields: Schema.Struct.Fields,
  key: (input: A) => string,
  run: (input: A) => Effect.Effect<void, unknown, any>,
  context: () => Context.Context<any>,
): Effect.Effect<WorkflowStarter<A>, never, any> {
  return Effect.gen(function* () {
    yield* requireEngine(kind, name, context());
    const workflow = definitionOf(kind, name, fields, key) as any;
    const handler = (input: A) =>
      Effect.suspend(() => run(input)).pipe(
        // The workflow's own services stay: only the app's are added.
        Effect.provideContext(context()),
        Effect.tapCause((cause) =>
          Effect.sync(() => {
            if (!Cause.hasInterruptsOnly(cause))
              console.error(
                `[Brick] ${kind === "Listener" ? "Workflow listener" : "Workflow schedule"} '${name}' failed:`,
                Cause.pretty(cause),
              );
          }),
        ),
      );
    yield* Layer.build(workflow.toLayer(handler)).pipe(
      Effect.provideContext(context()),
    );
    return {
      name,
      start: (input: A) =>
        (
          workflow.execute(input, { discard: true }) as Effect.Effect<string>
        ).pipe(Effect.provideContext(context()), Effect.asVoid),
    };
  }) as unknown as Effect.Effect<WorkflowStarter<A>, never, any>;
}

/** The workflow of a `workflow: true` listener. Needs `Scope`: the runs belong to it. */
export const listenerWorkflow = (
  listener: EventListener,
  context: () => Context.Context<any>,
) =>
  register<Omit<EventDelivery, "attempt">>(
    "Listener",
    listener.name,
    EventFields,
    listenerKey,
    (event) => listener.run(event as EventDelivery),
    context,
  );

/** The workflow of a `workflow: true` schedule. Needs `Scope`: the runs belong to it. */
export const scheduleWorkflow = (
  schedule: Schedule,
  context: () => Context.Context<any>,
) =>
  register<Omit<ScheduleRun, "attempt">>(
    "Schedule",
    schedule.name,
    RunFields,
    scheduleKey,
    (run) => schedule.run(run as ScheduleRun),
    context,
  );
