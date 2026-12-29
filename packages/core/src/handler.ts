import { Cause, Effect } from "effect";
import { inCall } from "./context";

/** What a generator handler may `yield*`. */
export type Yielded = Effect.Effect<any, any, any>;

/**
 * What a callback returns: an Effect, or a generator that yields Effects. Brick
 * runs a generator under `Effect.fn`, so the call gets a span named after it.
 * `G` is what the generator yields, so its requirements reach the type of the
 * action. A literal in a result is not checked against the output schema, in
 * either form: write `as const` or `satisfies typeof Output.Type` on it.
 * `N` is what the generator is resumed with: `any` lets another one delegate to it (`yield*`).
 */
export type Handled<A, E, R, G extends Yielded = never, N = never> =
  | Effect.Effect<A, E, R>
  | Generator<G, A, N>;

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

/** The error for a callback that returned no Effect and no generator. TypeScript refuses one, but `any` lets it through. */
function notHandled(name: string, result: any): TypeError {
  const found =
    typeof result?.then === "function"
      ? "a Promise"
      : typeof result?.next === "function"
        ? "an async generator"
        : result === undefined
          ? "nothing"
          : "a plain value";
  return new TypeError(
    `The callback of '${name}' returned ${found}. Write it as function* and yield* each step (yield* Effect.promise(() => ...) for a Promise), or return an Effect.`,
  );
}

/** Logs why `promise` rejects, when it does, with the loggers of the call. */
const logRejection = (name: string, promise: Promise<unknown>) => {
  const reason = promise.then(() => undefined, Cause.die);
  return Effect.forkDetach(
    Effect.flatMap(
      Effect.promise(() => reason),
      (cause) =>
        cause
          ? Effect.logError(`The Promise of '${name}' rejected`, cause)
          : Effect.void,
    ),
  );
};

const isGenerator = (result: any): boolean =>
  typeof result?.next === "function" &&
  typeof result[Symbol.asyncIterator] !== "function";

let skipping = false;
/** From now on a generator runs without `Effect.fn`, and so without a span, wherever `TracerEnabled` is off: an app has `unrecordedSpans: false`. */
export const skipUnrecordedSpans = (): void => {
  skipping = true;
};

/**
 * Makes a callback that may be a generator function return an Effect. A
 * generator runs under `Effect.fn(name)`: one span per call. A callback that
 * returns an Effect is called as it is. A callback that receives a call's `ctx`
 * (as its argument, or as its argument's `ctx`) runs as part of that call, so
 * `emitEvent` and `Effect.log` know it. With `entered`, whoever calls it runs it
 * in that call already.
 */
export function handler<F extends (...args: any[]) => unknown>(
  name: string,
  fn: F,
  entered = false,
): (...args: Parameters<F>) => Run<ReturnType<F>> {
  let traced: ((iterator: unknown) => unknown) | undefined;
  return (...args) => {
    const result = fn(...args);
    const ctx = args[0]?.ctx ?? args[0];
    if (Effect.isEffect(result)) return inCall(ctx, result, entered) as never;
    if (!isGenerator(result)) {
      const refused = Effect.die(notHandled(name, result));
      // One that rejects unseen ends the process, so its reason is logged; the call does not wait for it.
      // Only a plain one: a lazy query, such as Bun's (a subclass), runs when it is called.
      return inCall(
        ctx,
        (result as any)?.constructor === Promise
          ? Effect.andThen(logRejection(name, result as any), refused)
          : refused,
      ) as never;
    }
    // `Effect.fn` runs any iterator its body returns, as it does a generator's.
    // The place of the call is this line every time, so it is not captured.
    traced ??= Effect.fn(name, { captureStackTrace: false })(
      ((iterator: unknown) => iterator) as never,
    ) as never;
    const run = traced;
    return inCall(
      ctx,
      (skipping
        ? Effect.withFiber((fiber) =>
            fiber.cache.tracerEnabled
              ? (run(result) as Effect.Effect<unknown>)
              : Effect.gen(() => result as Generator<Yielded, unknown, never>),
          )
        : run(result)) as Effect.Effect<unknown>,
      entered,
    ) as never;
  };
}
