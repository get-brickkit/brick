import { Cause, Context, Effect, Tracer } from "effect";
import { inCall } from "./context";

/** What a generator handler may `yield*`. */
export type Yielded = Effect.Effect<any, any, any>;

/**
 * What a callback returns: an Effect, or a generator that yields Effects. Brick
 * runs a generator under `Effect.fn`, so the call gets a span named after it.
 * `G` is what the generator yields, so its requirements reach the type of the
 * action. A literal in a result is not checked against the output schema, in
 * either form: write `as const` or `satisfies typeof Output.Type` on it.
 */
export type Handled<A, E, R, G extends Yielded = never> =
  | Effect.Effect<A, E, R>
  | Generator<G, A, never>;

/** `Handled` for a callback whose errors and requirements are not tracked. */
export type AnyHandled<A = unknown> =
  | Effect.Effect<A, unknown, any>
  | Generator<Yielded, A, never>;

/** What running a callback gives: its Effect, or a generator's as an Effect. */
export type Run<T> =
  T extends Effect.Effect<any, any, any>
    ? T
    : T extends Generator<infer Y extends Yielded, infer A, any>
      ? Effect.Effect<A, Effect.Error<Y>, Effect.Services<Y>>
      : never;

type Frame = Context.Service.Shape<typeof Cause.StackTrace>;

/** The trace of an error, with a line for `name` below the ones it has. */
const below = (frame: Frame | undefined, name: string): Frame =>
  frame
    ? { ...frame, parent: below(frame.parent, name) }
    : { name, stack: () => undefined, parent: undefined };

/** `cause`, with the handler's name in the trace of each error: what an error from a library, which may show no line of the app, is found by. */
const inHandler = <E>(cause: Cause.Cause<E>, name: string) =>
  Cause.fromReasons(
    cause.reasons.map((reason) =>
      reason.annotate(
        Context.make(
          Cause.StackTrace,
          below(
            reason.annotations.get(Cause.StackTrace.key) as Frame | undefined,
            name,
          ),
        ),
        { overwrite: true },
      ),
    ),
  );

/** Runs a generator a handler returned. */
const untraced = Effect.fnUntraced(
  ((iterator: unknown) => iterator) as never,
) as (iterator: unknown) => Effect.Effect<unknown, unknown>;

/**
 * Makes a callback that may be a generator function return an Effect. A
 * generator runs under `Effect.fn(name)`, one span per call, when a tracer
 * takes the span: `telemetry`, or a tracer of the app's layer. A callback that
 * returns an Effect is called as it is. A callback that receives a call's `ctx`
 * (as its argument, or as its argument's `ctx`) runs as part of that call, so
 * `emitEvent` and `Effect.log` know it.
 */
export function handler<F extends (...args: any[]) => unknown>(
  name: string,
  fn: F,
): (...args: Parameters<F>) => Run<ReturnType<F>> {
  let traced: ((iterator: unknown) => unknown) | undefined;
  return (...args) => {
    const result = fn(...args);
    const ctx = args[0]?.ctx ?? args[0];
    if (Effect.isEffect(result)) return inCall(ctx, result) as never;
    // `Effect.fn` runs any iterator its body returns, as it does a generator's.
    // The place of the call is this line every time, so it is not captured.
    traced ??= Effect.fn(name, { captureStackTrace: false })(
      ((iterator: unknown) => iterator) as never,
    ) as never;
    return inCall(
      ctx,
      Effect.withFiber((fiber) => {
        const { tracer } = fiber.cache;
        // Without a tracer a span would be made, timed and dropped, for more than the rest of a small action costs.
        return tracer && tracer !== Tracer.nativeTracer
          ? (traced!(result) as Effect.Effect<unknown>)
          : Effect.catchCause(untraced(result), (cause) =>
              Effect.failCause(inHandler(cause, name)),
            );
      }),
    ) as never;
  };
}
