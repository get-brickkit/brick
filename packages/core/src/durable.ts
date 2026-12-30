// What makes the `run` of a listener or a schedule durable. A package brings the engine; core only reads its mark.
import type { Context, Effect, Layer, Scope } from "effect";

/** The mark on a durable `run`, and on the listener or schedule made with it. */
export const DURABLE: unique symbol = Symbol.for(
  "brickkit.core.durable",
) as never;

/** What a workflow is named after. */
export type DurableKind = "Listener" | "Schedule";

/** A listener or a schedule, as far as its durable run needs it. */
export interface DurableWork {
  readonly name: string;
  /** `run` is a durable workflow. */
  readonly workflow?: boolean;
  readonly run: (input: any) => Effect.Effect<void, unknown, any>;
  readonly [DURABLE]?: Durable;
}

/** Starts a durable run, and returns once it has started. */
export interface WorkflowStarter {
  readonly start: (input: object) => Effect.Effect<void, unknown>;
}

/** The workflow of a listener or a schedule, without its run. */
export interface DurableDefinition {
  readonly toLayer: (
    run: (input: any) => Effect.Effect<void>,
  ) => Layer.Layer<never, never, any>;
}

/** How to define and register the workflow of one kind of work. */
export interface Durable {
  readonly definition: (name: string) => DurableDefinition;
  /** Dies when the app has no engine for `work`. */
  readonly requireEngine: (
    work: DurableWork,
    context: Context.Context<any>,
  ) => Effect.Effect<void>;
  /** Registers the workflow, whose runs belong to the `Scope`. */
  readonly register: (
    work: DurableWork,
    context: () => Context.Context<any>,
  ) => Effect.Effect<WorkflowStarter, never, Scope.Scope>;
}

/** What a durable `run` carries, for whoever declares it to bind to its kind. */
export interface DurableMark {
  readonly bind: (kind: DurableKind) => Durable;
}

/**
 * A durable `run`, as a listener or a schedule takes it. It is a plain function
 * type, so TypeScript infers what `durable(run)` is given from where it is used.
 * `TGiven` is what the engine provides to it.
 */
export interface DurableRun<in TInput, out TOut, out TGiven = never> {
  (input: TInput): TOut;
  readonly "~given"?: TGiven;
}

/** What `run` carries, when it is durable. */
export const durableOf = (
  run: unknown,
  kind: DurableKind,
): Durable | undefined =>
  (run as { [DURABLE]?: DurableMark } | undefined)?.[DURABLE]?.bind(kind);
