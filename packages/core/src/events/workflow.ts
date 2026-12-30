import { asRun } from "../told";
import { Context, Effect, Layer, Schema, type Scope } from "effect";
import { Workflow, WorkflowEngine } from "effect/workflow";
import type { EventListener } from "./types";
import { ofEvent, tell } from "../failures";

/** A run that is not a listener's: a schedule's. */
interface DurableRun {
  readonly name: string;
  readonly workflow: boolean;
  readonly run: (input: any) => Effect.Effect<void, unknown, any>;
}

/** A listener or a schedule: what `workflow: true` makes durable. */
export type DurableWork = EventListener | DurableRun;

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

/** What names and starts the workflow of a listener or a schedule. */
const kindOf = (
  part: DurableWork,
): {
  kind: "Listener" | "Schedule";
  fields: Schema.Struct.Fields;
  key: (input: any) => string;
} =>
  "on" in part
    ? {
        kind: "Listener",
        fields: EventFields,
        key: (event: { deliveryId: string }) => event.deliveryId,
      }
    : {
        kind: "Schedule",
        fields: RunFields,
        key: (run: { runKey: string }) => `schedule:${run.runKey}`,
      };

/** Starts a durable run of a listener's or schedule's `run`, and returns once it has started. */
export interface WorkflowStarter {
  readonly start: (input: object) => Effect.Effect<void, unknown>;
}

/** Dies when the app has no `WorkflowEngine` for `part`, which runs a workflow. */
export const requireEngine = (
  part: DurableWork,
  context: Context.Context<any>,
) =>
  Context.getOption(context, WorkflowEngine.WorkflowEngine)._tag === "None"
    ? Effect.die(
        new Error(
          `${"on" in part ? "Event listener" : "Schedule"} '${part.name}' runs a workflow, so the app's layer needs a workflow engine: add workflowEngine(database) to \`Brick.App({ layer })\`.`,
        ),
      )
    : Effect.void;

/** Whether a workflow of this name is the `run` of a listener or a schedule. */
export const isRegistered = (name: string): boolean =>
  /^Brick(Listener|Schedule)\//.test(name);

/** The workflow of a `workflow: true` listener or schedule, without its run: a host that declares each one before the app runs registers it by this. */
export const workflowDefinition = (part: DurableWork) => {
  const { kind, fields, key } = kindOf(part);
  return Workflow.make(`Brick${kind}/${part.name}`, {
    payload: fields,
    idempotencyKey: key as never,
  });
};

/**
 * Registers the `run` of a `workflow: true` listener or schedule as a durable
 * workflow on the app's `WorkflowEngine`. The run is named after its key, so a
 * delivery or a due time that is tried again finds the run it started instead of
 * starting another. A failure of `run` ends the run as failed, with its cause,
 * and is logged: the workflow retries its own steps, not the delivery.
 * Needs `Scope`: the runs belong to it.
 *
 * @param context - The app's context, which holds the engine and what `run` needs.
 * @throws (as a defect) When the app has no `WorkflowEngine`.
 */
export const registerWorkflow = (
  part: DurableWork,
  context: () => Context.Context<any>,
) =>
  Effect.gen(function* () {
    yield* requireEngine(part, context());
    const workflow = workflowDefinition(part) as any;
    const handler = (input: any) => {
      const ran = asRun(Effect.suspend(() => part.run(input))).pipe(
        Effect.tapCause((cause) =>
          tell(
            `[Brick] Workflow ${"on" in part ? "listener" : "schedule"} '${part.name}' failed`,
            cause,
            { place: "workflow", name: part.name },
          ),
        ),
        // The workflow's own services stay: only the app's are added.
        Effect.provideContext(context()),
      );
      // A run of a schedule has no event.
      return "on" in part ? ofEvent(input.id, ran) : ran;
    };
    yield* Layer.build(workflow.toLayer(handler)).pipe(
      Effect.provideContext(context()),
    );
    return {
      start: (input: object) =>
        (
          workflow.execute(input, { discard: true }) as Effect.Effect<string>
        ).pipe(Effect.provideContext(context()), Effect.asVoid),
    };
  }) as unknown as Effect.Effect<WorkflowStarter, never, Scope.Scope>;
