import { Clock, Duration, Effect, type Schedule } from "effect";

/** The real clock, also where a test provides a TestClock. */
export const liveClock: Clock.Clock = Effect.runSync(
  Clock.clockWith(Effect.succeed),
);
// Effect's own clock keeps the process alive while it sleeps; Brick's polling must not.
const unrefClock: Clock.Clock = Object.assign(Object.create(liveClock), {
  sleep: (duration: Duration.Duration) =>
    Effect.callback<void>((resume) => {
      const handle = setTimeout(
        () => resume(Effect.void),
        Duration.toMillis(duration),
      );
      handle.unref?.();
      return Effect.sync(() => clearTimeout(handle));
    }),
});

/**
 * Runs `effect` on a clock whose sleeps do not hold the process open. A clock
 * that is not the live one (a TestClock) is kept, so a test drives the time.
 */
export const unref = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.clockWith((clock) =>
    clock === liveClock
      ? Effect.provideService(effect, Clock.Clock, unrefClock)
      : effect,
  );

/**
 * Repeats `tick` on `schedule`, with the pauses on the unref clock. The tick
 * itself, and the fibers it forks (listener deliveries, schedule runs), keep
 * the clock of the caller: a listener that sleeps must hold the process open.
 */
export const pollUnref = <A, E, R, O>(
  tick: Effect.Effect<A, E, R>,
  schedule: Schedule.Schedule<O, unknown>,
) =>
  Effect.clockWith((clock) =>
    unref(
      Effect.repeat(Effect.provideService(tick, Clock.Clock, clock), schedule),
    ),
  );
