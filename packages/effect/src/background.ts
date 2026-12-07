import { Cause, Clock, Duration, Effect, Layer, Option } from "effect";
import { unref } from "./events/unref";
import { ProcessRole } from "./role";
import { ATTR } from "./telemetry-names";

/** What `background` takes besides the effect. */
export interface BackgroundOptions {
  /**
   * Run the effect again at this fixed rate, for ever: a poller. A run that is
   * still going when the next is due makes the process skip that one, and the
   * next starts on the following beat, so runs never overlap. Without it, the
   * effect runs once, and a loop is its own.
   */
  readonly every?: Duration.Input;
}

/**
 * One run of a background effect: a root span `background <name>` (so the SQL,
 * fetches and log lines of the run reach the dashboard's traces), and a failure
 * or defect logged as the full `Cause` and swallowed. Only an interrupt passes.
 */
const run = <E, R>(name: string, effect: Effect.Effect<unknown, E, R>) =>
  effect.pipe(
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logError(`[Brick] Background '${name}' failed`, cause),
    ),
    Effect.withSpan(`background ${name}`, {
      root: true,
      attributes: { [ATTR.background]: name },
    }),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void,
    ),
  );

/** `tick` at a fixed rate: a run that overruns skips the beats it covered. One fiber, with the pauses on Brick's unref clock. */
const everyBeat = <E, R>(
  tick: Effect.Effect<unknown, E, R>,
  interval: Duration.Input,
) => {
  const beat = Duration.toMillis(interval);
  return Effect.forever(
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      yield* tick;
      const now = yield* Clock.currentTimeMillis;
      const next =
        startedAt + (Math.floor((now - startedAt) / beat) + 1) * beat;
      yield* unref(Effect.sleep(next - now));
    }),
  );
};

/**
 * Work that belongs to the app and not to a request: a poller, a consumer, a
 * cache warmer. A layer for brick({ layer }), so it starts when the app starts
 * (`start()`, `serve()`, `brick start`) and stops with it, with the services
 * of the app in reach.
 *
 * - A failure or a defect is logged as the full `Cause`, and the work goes on
 *   when it has `every`. Without `every`, it ends: a loop of your own that
 *   throws stops there.
 * - Each run is a root span, `background <name>`.
 * - Its pauses do not hold the process open.
 * - A process with the `api` role does not run it: see `Role`.
 *
 * @throws When `every` is not a positive duration.
 *
 * @example
 * const Poller = background("org-research.poll", pollQueue, { every: "30 seconds" });
 * export default brick({ services, layer: Layer.mergeAll(WorkflowLive, Poller) });
 */
export const background = <E, R>(
  name: string,
  effect: Effect.Effect<unknown, E, R>,
  options: BackgroundOptions = {},
): Layer.Layer<never, never, R> => {
  if (options.every !== undefined && !(Duration.toMillis(options.every) > 0))
    throw new Error(
      `Brick: background '${name}': every must be a positive duration.`,
    );
  const work = run(name, effect);
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const role = yield* Effect.serviceOption(ProcessRole);
      if (Option.getOrElse(role, () => "all") === "api") return;
      yield* Effect.forkScoped(
        options.every === undefined ? work : everyBeat(work, options.every),
      );
    }),
  );
};
