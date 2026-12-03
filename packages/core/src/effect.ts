import { AsyncLocalStorage } from "node:async_hooks";
import {
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  ManagedRuntime,
  type Layer,
} from "effect";
import { ActionExecutionError } from "./types";

/**
 * Declare the services your app's `layer` provides, so a callback may return
 * an Effect that needs them:
 *
 * declare module "@brickkit/core" { interface Register { services: Probe | Mailer } }
 */
// oxlint-disable-next-line no-empty-interface -- augmented by apps
export interface Register {}

/** The services every Effect a callback returns may need: those in `Register`. */
export type AppServices = Register extends { services: infer S } ? S : never;

/** What a callback may return: the value, a Promise of it, or an Effect that succeeds with it. */
export type Returns<A> =
  | A
  | Promise<A>
  | Effect.Effect<A, unknown, AppServices>;

/**
 * Any value but an Effect, for callbacks whose result is open: `Returns<unknown>`
 * would collapse to `unknown` and let an Effect needing any service through. A
 * result typed `unknown` must be narrowed (or cast) first.
 */
export type NotEffect =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | (object & { readonly "~effect/Effect"?: never });

/** The layer `brick({ layer })` takes: it must provide every service in `Register`. */
export type AppLayer = Layer.Layer<AppServices, unknown, never>;

type Runtime = ManagedRuntime.ManagedRuntime<AppServices, unknown>;
const running = new AsyncLocalStorage<Runtime>();
const runtimes = new WeakMap<object, Runtime>();

export function appRuntime(layer: AppLayer | undefined): Runtime | undefined {
  return layer && ManagedRuntime.make(layer);
}

export function bindRuntime(owner: object, runtime: Runtime | undefined): void {
  if (runtime) runtimes.set(owner, runtime);
  else runtimes.delete(owner);
}

/** Drop `owner`'s binding if it is still `runtime`, so a later app's binding survives this one's stop. */
export function unbindRuntime(
  owner: object,
  runtime: Runtime | undefined,
): void {
  if (runtime && runtimes.get(owner) === runtime) runtimes.delete(owner);
}

/** Run `fn` so the Effects its callbacks return get the runtime bound to `owner` (a service), or `runtime`. */
export function withRuntime<T>(
  owner: object | Runtime | undefined,
  fn: () => T,
): T {
  const runtime =
    owner && ManagedRuntime.isManagedRuntime(owner)
      ? (owner as Runtime)
      : owner && runtimes.get(owner);
  return runtime ? running.run(runtime, fn) : fn();
}

/**
 * The value a callback returned, with an Effect run first, on the app's
 * runtime: a value or Promise comes back as it is, so a synchronous callback
 * stays synchronous. A failed Effect throws the original error, so it is
 * mapped as a thrown one is. With `forRequest`, an Effect that was only
 * interrupted (the client left, or a shared run it waited on was cancelled)
 * throws a 499, which is not a server fault; background callers (schedules,
 * listeners, lifecycles) get the interrupt as it is.
 */
export function settle<T>(
  value: Returns<T>,
  forRequest = false,
): T | Promise<T> {
  if (!Effect.isEffect(value)) return value as T | Promise<T>;
  const runtime = running.getStore();
  const effect = value as Effect.Effect<T, unknown, never>;
  return (
    runtime
      ? runtime.runPromiseExit<T, unknown>(effect)
      : Effect.runPromiseExit(effect)
  ).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value as T;
    const error = Cause.squash(exit.cause);
    if (forRequest && Cause.hasInterruptsOnly(exit.cause))
      throw new ActionExecutionError(
        "CLIENT_CLOSED_REQUEST",
        "Client Closed Request",
        499,
        undefined,
        { cause: error },
      );
    throw error;
  });
}

// Effect's own clock keeps the process alive while it sleeps; Brick's polling must not.
const unrefClock: Clock.Clock = Object.assign(
  Object.create(Effect.runSync(Clock.clockWith(Effect.succeed))),
  {
    sleep: (duration: Duration.Duration) =>
      Effect.callback<void>((resume) => {
        const handle = setTimeout(
          () => resume(Effect.void),
          Duration.toMillis(duration),
        );
        handle.unref?.();
        return Effect.sync(() => clearTimeout(handle));
      }),
  },
);

export const unref = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.provideService(effect, Clock.Clock, unrefClock);
