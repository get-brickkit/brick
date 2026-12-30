import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  type Scope,
} from "effect";
import { unref } from "./events/unref";
import { ProcessRole } from "./role";
import { noteBackground } from "./features";
import { ATTR } from "./client/telemetry-names";
import { logLineOf, tell } from "./failures";
import { asRun } from "./told";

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
 * The scope an app's background fibers run in, so `stop()` can end them before
 * the plugins and events stop. Outside `Brick.App()`, a `background` layer runs in
 * the scope of the layer.
 *
 * @internal
 */
export class BackgroundScope extends Context.Service<
  BackgroundScope,
  Scope.Scope
>()("@brickkit/core/BackgroundScope") {}

/**
 * One run of a background effect: a root span `background <name>` (so the SQL,
 * fetches and log lines of the run reach the dashboard's traces), and a failure
 * or defect logged as the full `Cause` and swallowed. An interrupt that came
 * from inside the run (a child fiber, `Effect.interrupt`) is logged and
 * swallowed too, so a poller goes on. The interrupt of the fiber itself, by its
 * scope closing, is not caught: Effect does not run handlers for it.
 */
const run = <E, R>(name: string, effect: Effect.Effect<unknown, E, R>) =>
  asRun(effect).pipe(
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? logLineOf("warn", `[Brick] Background '${name}' was interrupted`)
        : tell(`[Brick] Background '${name}' failed`, cause, {
            place: "background",
            name,
          }),
    ),
    Effect.withSpan(`background ${name}`, {
      root: true,
      attributes: { [ATTR.background]: name },
    }),
    Effect.ignoreCause,
  );

/**
 * `tick` at a fixed rate, anchored to the first beat: the beats are `first + n *
 * interval`, so the pauses never add up to a drift. A run that overruns skips
 * the beats it covered. One fiber, with the pauses on Brick's unref clock.
 */
const everyBeat = <E, R>(
  tick: Effect.Effect<unknown, E, R>,
  interval: Duration.Input,
) => {
  const beat = Duration.toMillis(interval);
  return Effect.gen(function* () {
    const first = yield* Clock.currentTimeMillis;
    for (let n = 0; ;) {
      yield* tick;
      const now = yield* Clock.currentTimeMillis;
      // At least the next beat, even when the timer fired a little early.
      n = Math.max(n + 1, Math.floor((now - first) / beat) + 1);
      yield* unref(Effect.sleep(Math.max(0, first + n * beat - now)));
    }
  });
};

/**
 * Work that belongs to the app and not to a request: a poller, a consumer, a
 * cache warmer. A layer for Brick.App({ layer }), so it starts when the app starts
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
 * export default Brick.App({ services, layer: Layer.mergeAll(WorkflowLive, Poller) });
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
  noteBackground();
  const work = run(name, effect);
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const role = yield* Effect.serviceOption(ProcessRole);
      if (Option.getOrElse(role, () => "all") === "api") return;
      const fiber =
        options.every === undefined ? work : everyBeat(work, options.every);
      const scope = yield* Effect.serviceOption(BackgroundScope);
      yield* Option.isSome(scope)
        ? Effect.forkIn(fiber, scope.value)
        : Effect.forkScoped(fiber);
    }),
  );
};
