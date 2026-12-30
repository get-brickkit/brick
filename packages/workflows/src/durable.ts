import {
  asRun,
  DURABLE,
  type Durable,
  type DurableKind,
  type DurableMark,
  type DurableRun,
  type DurableWork,
  noteWorkflows,
  ofEvent,
  tell,
  type WorkflowStarter,
} from "@brickkit/core/part";
import { Context, Effect, Layer, Schema, type Scope } from "effect";
import { Workflow, WorkflowEngine } from "effect/workflow";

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

/** What names and starts the workflow of each kind. */
const KINDS = {
  Listener: {
    fields: EventFields,
    key: (event: { deliveryId: string }) => event.deliveryId,
    label: "Event listener",
  },
  Schedule: {
    fields: RunFields,
    key: (run: { runKey: string }) => `schedule:${run.runKey}`,
    label: "Schedule",
  },
} as const;

/** Whether a workflow of this name is the `run` of a listener or a schedule. */
export const isRegistered = (name: string): boolean =>
  /^Brick(Listener|Schedule)\//.test(name);

/** The workflow of a durable listener or schedule, without its run: a host that declares each one before the app runs registers it by this. */
const workflowOf = (kind: DurableKind, name: string) => {
  const { fields, key } = KINDS[kind];
  return Workflow.make(`Brick${kind}/${name}`, {
    payload: fields as Schema.Struct.Fields,
    idempotencyKey: key as never,
  });
};

/** Dies when the app has no `WorkflowEngine` for `part`, which runs a workflow. */
const requireEngine = (
  kind: DurableKind,
  part: DurableWork,
  context: Context.Context<any>,
) =>
  Context.getOption(context, WorkflowEngine.WorkflowEngine)._tag === "None"
    ? Effect.die(
        new Error(
          `${KINDS[kind].label} '${part.name}' runs a workflow, so the app's layer needs a workflow engine: add workflowEngine(database) to \`Brick.App({ layer })\`.`,
        ),
      )
    : Effect.void;

/**
 * Registers the durable `run` of a listener or a schedule as a workflow on the
 * app's `WorkflowEngine`. The run is named after its key, so a delivery or a
 * due time that is tried again finds the run it started instead of starting
 * another. A failure of `run` ends the run as failed, with its cause, and is
 * logged: the workflow retries its own steps, not the delivery.
 * Needs `Scope`: the runs belong to it.
 *
 * @param context - The app's context, which holds the engine and what `run` needs.
 * @throws (as a defect) When the app has no `WorkflowEngine`.
 */
const register = (
  kind: DurableKind,
  part: DurableWork,
  context: () => Context.Context<any>,
) =>
  Effect.gen(function* () {
    yield* requireEngine(kind, part, context());
    const workflow = workflowOf(kind, part.name) as any;
    const handler = (input: any) => {
      const ran = asRun(Effect.suspend(() => part.run(input))).pipe(
        Effect.tapCause((cause) =>
          tell(
            `[Brick] Workflow ${kind.toLowerCase()} '${part.name}' failed`,
            cause,
            { place: "workflow", name: part.name },
          ),
        ),
        // The workflow's own services stay: only the app's are added.
        Effect.provideContext(context()),
      );
      // A run of a schedule has no event.
      return kind === "Listener" ? ofEvent(input.id, ran) : ran;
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

const MARK: DurableMark = {
  bind: (kind): Durable => ({
    definition: (name) => workflowOf(kind, name) as never,
    requireEngine: (part, context) => requireEngine(kind, part, context),
    register: (part, context) => register(kind, part, context),
  }),
};

/** A workflow starts once however often its delivery or due time is tried, so its run has no `attempt`. */
type WithoutAttempt<T> = T extends { attempt: number } ? Omit<T, "attempt"> : T;

/**
 * Makes the `run` of a listener or a schedule a durable workflow on the app's
 * `WorkflowEngine` (put `workflowEngine(database)` in the app's `layer`). It may
 * use `Activity`, `DurableClock` and `DurableDeferred`, and a restart resumes it
 * where it stopped. It gets the delivery or the run without `attempt`: the
 * delivery or due time counts as done once the workflow has started, and starts
 * one workflow however often it is tried. The workflow retries its own steps, so
 * a failure of `run` is logged and does not retry the delivery or the due time.
 *
 * @param run - An Effect, or a generator that yields them.
 * @example
 * orders.listener({ name: "refund", on: orders.events.cancelled, run: durable(refund) });
 */
export function durable<TInput, TOut>(
  run: (input: WithoutAttempt<TInput>) => TOut,
): DurableRun<TInput, TOut, WorkflowEngine.WorkflowInstance> {
  noteWorkflows();
  if (typeof run !== "function")
    throw new Error("durable(run): run must be a function");
  return Object.assign((input: WithoutAttempt<TInput>) => run(input), {
    [DURABLE]: MARK,
  }) as never;
}
