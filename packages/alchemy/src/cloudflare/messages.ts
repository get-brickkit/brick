import type { RecordingHooks } from "@brickkit/core/host";
import { type Context, Effect } from "effect";

/** Logs a failure and goes on. */
export const logged = (what: string) =>
  Effect.catchCause((cause) => Effect.logError(`[Brick] ${what}`, cause));

/** The messages around the commit of a transaction that records events. */
export const recordingHooks = (send: {
  readonly recover: Effect.Effect<void>;
  readonly now: Effect.Effect<void>;
}): Context.Service.Shape<typeof RecordingHooks> => ({
  // Before the commit, so it is there if the Worker dies right after. Its own failure must not undo the user's writes.
  onRecording: send.recover.pipe(
    logged("The recover message of an event was not sent"),
  ),
  onRecorded: send.now.pipe(
    logged("The queue was not told of an event, and finds it later"),
  ),
});

/** The longest a Cloudflare Queue holds a message back. */
export const MAX_DELAY_SECONDS = 12 * 60 * 60;

/**
 * Decides the delayed message that follows a batch, so that whatever is not
 * settled is looked at again when it is due. It remembers what this isolate sent,
 * or an outage, where each batch leaves the same work open, would add a message per batch.
 *
 * It asks for a message also when the work is due right now: it came due after the
 * batch looked, and nothing else may ever look again.
 */
export function makeFollowUps() {
  const sent = new Set<number>();
  return {
    /** The delay in seconds of the message to send, or `undefined` for none. */
    next(dueAt: Date | undefined, now = Date.now()): number | undefined {
      for (const firesAt of sent) if (firesAt <= now) sent.delete(firesAt);
      if (!dueAt) return undefined;
      const delaySeconds = Math.min(
        Math.max(1, Math.ceil((dueAt.getTime() - now) / 1000)),
        MAX_DELAY_SECONDS,
      );
      const firesAt = now + delaySeconds * 1000;
      // One that fires earlier will ask again itself.
      if ([...sent].some((other) => other <= firesAt)) return undefined;
      sent.add(firesAt);
      return delaySeconds;
    },
    /** The message could not be sent, so it counts for nothing. */
    failed: () => sent.clear(),
  };
}
