import { Context, Effect } from "effect";

/**
 * The services that one platform event (a queue batch, a cron fire) gives the
 * work it runs, such as its `Scope` and the clients bound to it. The listeners
 * and schedules that a `drain` starts see them, before the ones the app was
 * built with. Empty by default: in a process that lives on, a run sees the app's
 * services alone. `RunningApp` sets it to the services of the fiber that calls it.
 */
export const Execution = Context.Reference<Context.Context<never>>(
  "@brickkit/core/Execution",
  { defaultValue: () => Context.empty() },
);

/** `context`, the app's, under the services of the platform event that runs the current fiber. */
export const executionContext = <R>(
  context: Context.Context<R>,
): Effect.Effect<Context.Context<R>> =>
  Effect.map(Execution, (execution) =>
    Context.add(Context.merge(context, execution), Execution, execution),
  );
