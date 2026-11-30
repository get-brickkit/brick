import { watch } from "node:fs";
import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect";

/** A promise as a failure that keeps whatever it was rejected with. */
export const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error });

/** What an effect failed with, as it was thrown. */
export async function settle<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

/** Listen on the process while the scope is open. */
export const onProcess = (
  event: string,
  listener: (...args: any[]) => void,
  options: { keep?: () => boolean } = {},
) =>
  Effect.acquireRelease(
    Effect.sync(() => process.on(event, listener)),
    () =>
      Effect.sync(() => {
        if (!options.keep?.()) process.off(event, listener);
      }),
  );

/** Watch a path for as long as the scope is open. */
export const watchPath = (
  path: string,
  options: { recursive?: boolean },
  listener: (event: string, filename: string | null) => void,
) =>
  Effect.acquireRelease(
    Effect.sync(() => watch(path, { ...options, encoding: "utf8" }, listener)),
    (watcher) => Effect.sync(() => watcher.close()),
  );

/**
 * End the fiber that calls this at the first of these process events: its scope
 * closes, every finalizer runs, then the process exits with 0. A later one is
 * handed to `again`, which may exit at once. The listeners stay once an event
 * ended the run: the process is about to exit, and a signal that finds none
 * left would kill it before it can.
 */
export const interruptOn = (
  events: ReadonlyArray<string>,
  options: { again?: (event: string) => void } = {},
) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.fiber;
    let interrupted = false;
    for (const event of events) {
      yield* onProcess(
        event,
        () => {
          if (interrupted) return options.again?.(event);
          interrupted = true;
          void Effect.runPromise(Fiber.interrupt(fiber)).then(() =>
            process.exit(0),
          );
        },
        { keep: () => interrupted },
      );
    }
  });

/** `interruptOn` SIGINT and SIGTERM, which exit with 130 and 143 when sent twice. */
export const interruptOnSignal = (options: { onForce?: () => void } = {}) =>
  interruptOn(["SIGINT", "SIGTERM"], {
    again: (signal) => {
      options.onForce?.();
      process.exit(signal === "SIGINT" ? 130 : 143);
    },
  });

/**
 * Run `program` until it is stopped, in a scope of its own, and say when it is
 * up. A failure while it starts rejects `ready` with what it failed with.
 * `stop` ends it and runs its finalizers, as far as they are synchronous before
 * it returns.
 */
export function launch<A, E>(program: Effect.Effect<A, E, Scope.Scope>) {
  const ready = Deferred.makeUnsafe<A, E>();
  const fiber = Effect.runFork(
    Effect.scoped(
      program.pipe(
        Effect.tap((value) => Deferred.succeed(ready, value)),
        Effect.onError((cause) => Deferred.failCause(ready, cause)),
        Effect.andThen(Effect.never),
      ),
    ),
  );
  return {
    ready: settle(Deferred.await(ready)),
    stop: () => Effect.runPromise(Fiber.interrupt(fiber)),
  };
}

/**
 * Run `program` in a scope that outlives it, for a Promise API whose caller
 * closes what it started. A failure closes the scope again.
 */
export async function detach<A, E>(
  program: Effect.Effect<A, E, Scope.Scope>,
): Promise<{ value: A; close: () => void }> {
  const scope = Scope.makeUnsafe();
  const close = () => void Effect.runFork(Scope.close(scope, Exit.void));
  const value = await settle(
    program.pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    ),
  );
  return { value, close };
}
