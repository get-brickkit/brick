import { Clock, Duration, Effect } from "effect";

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

/** Runs `effect` on a clock whose sleeps do not hold the process open. */
export const unref = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, Clock.Clock, unrefClock);
