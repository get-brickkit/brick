import { Clock, Effect } from "effect";

/**
 * Now, on the clock of the fiber: the live one in an app, a `TestClock` in a
 * test. Use it, not `new Date()`, where a test must move the time.
 */
export const nowDate = Effect.map(
  Clock.currentTimeMillis,
  (ms) => new Date(ms),
);
