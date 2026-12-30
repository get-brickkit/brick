import { Cause, Context, Effect, Fiber, Option } from "effect";
import { HttpServerRequest } from "effect/http";

/** What a running call carries for code that has no `ctx`: `emitEvent` takes the database and trace id from it, and log lines the two ids. */
export interface CurrentCallValue {
  readonly db?: unknown;
  readonly traceId: string;
  readonly requestId: string;
  /** The `ctx` that the call began with: the call itself, for `noteTold`. */
  readonly of?: object | undefined;
}

/** The call whose callback is running. `undefined` in a listener or a schedule. */
export const CurrentCall = Context.Reference<CurrentCallValue | undefined>(
  "@brickkit/core/CurrentCall",
  { defaultValue: () => undefined },
);

/** The run around an action that is no call: of a listener, a loop, a socket's callback. */
const CurrentRun = Context.Reference<object | undefined>(
  "@brickkit/core/CurrentRun",
  { defaultValue: () => undefined },
);

const Told = Context.Service<"logged" | "stored">("@brickkit/core/Told");
const TOLD = Context.make(Told, "logged");
const STORED = Context.make(Told, "stored");

/**
 * `cause`, marked as logged and reported. The mark is an annotation, which a
 * reason keeps when Effect copies it. It is not on the error: one that is
 * thrown again is a new failure.
 */
export const asTold = <E>(cause: Cause.Cause<E>): Cause.Cause<E> =>
  Cause.annotate(cause, TOLD);

/** `cause` of a workflow's run that was read from its table. An older version of Brick may not have logged it, so whoever waits for it does. */
export const asStored = <E>(cause: Cause.Cause<E>): Cause.Cause<E> =>
  Cause.annotate(cause, STORED);

export const isStored = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.some((reason) => reason.annotations.get(Told.key) === "stored");

export const isTold = (reason: Cause.Reason<unknown>): boolean =>
  reason.annotations.has(Told.key);

/** The request that a fiber answers. For an endpoint it stands for the run, as the fiber has it already. */
const requestOf = (context: Context.Context<never>): object | undefined =>
  Option.getOrUndefined(
    Context.getOption(context, HttpServerRequest.HttpServerRequest),
  );

/** The calls, runs and requests in which an action told of an error. */
// One for all copies of this package, as in failures.ts.
const TELLINGS = Symbol.for("brickkit.core.tellings");
const tellings: WeakMap<object, WeakSet<object>> = (globalThis as any)[
  TELLINGS
] ?? new WeakMap();
(globalThis as any)[TELLINGS] = tellings;

/**
 * Notes, for the call and the run around the action that ends, that it told of
 * `error`. `Effect.orDie` and others put the error in a new cause, without the
 * mark of `asTold`. A fiber that they fork is in the same call.
 */
export const noteTold = (error: object): void => {
  const context = Fiber.getCurrent()?.context;
  if (!context) return;
  for (const around of [
    Context.get(context, CurrentCall)?.of,
    Context.get(context, CurrentRun),
    requestOf(context),
  ]) {
    if (!around) continue;
    const seen = tellings.get(error);
    if (seen) seen.add(around);
    else tellings.set(error, new WeakSet([around]));
  }
};

/** Whether an action that ran in the call or the run `around` told of `error`. */
export const toldIn = (error: unknown, around: object | undefined): boolean =>
  around !== undefined && tellings.get(error as object)?.has(around) === true;

/** `toldIn`, for the call that has `ctx` and ends in this fiber. One that got the ids of the call around it is noted as that call. */
export const toldInCall = (
  error: unknown,
  ctx: object | undefined,
): boolean => {
  if (toldIn(error, ctx)) return true;
  const context = Fiber.getCurrent()?.context;
  const around = context && Context.get(context, CurrentCall);
  const { traceId, requestId } = (ctx ?? {}) as Partial<CurrentCallValue>;
  return (
    around !== undefined &&
    around.traceId === traceId &&
    around.requestId === requestId &&
    toldIn(error, around.of)
  );
};

const errorOf = (reason: Cause.Reason<unknown>): unknown =>
  Cause.isFailReason(reason)
    ? reason.error
    : Cause.isDieReason(reason)
      ? reason.defect
      : undefined;

/** `cause`, marked where an action in `run` told of the failure. */
const markedIn = <E>(cause: Cause.Cause<E>, run: object): Cause.Cause<E> =>
  cause.reasons.some((reason) => toldIn(errorOf(reason), run))
    ? Cause.fromReasons(
        cause.reasons.map((reason) =>
          toldIn(errorOf(reason), run) ? reason.annotate(TOLD) : reason,
        ),
      )
    : cause;

/** `cause` of a request that this fiber answers, marked like the end of a run. */
export const markedInRequest = <E>(cause: Cause.Cause<E>): Cause.Cause<E> => {
  const context = Fiber.getCurrent()?.context;
  const request = context && requestOf(context);
  return request ? markedIn(cause, request) : cause;
};

/** `effect` as a run of its own, whose end is marked where an action in it told of the failure. */
export const asRun = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const run = {};
    return effect.pipe(
      Effect.provideService(CurrentRun, run),
      Effect.catchCause((cause) => Effect.failCause(markedIn(cause, run))),
    );
  });
