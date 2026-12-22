import { Context, type Effect } from "effect";

/** What a host that delivers events through a queue runs when the app records one, in the fiber that records it. */
export interface RecordingHooks {
  /**
   * Runs inside the transaction, before the commit, once however many events the
   * transaction records: leave a delayed message here, for a process that dies
   * right after the commit. A defect in it rolls the transaction back.
   */
  readonly onRecording?: Effect.Effect<void>;
  /**
   * Runs after the commit of a transaction that recorded events, once, and never
   * after a rollback: wake the consumer here. A defect in it is logged, because
   * the events are recorded already.
   */
  readonly onRecorded?: Effect.Effect<void>;
}

/**
 * The host's `RecordingHooks`. Provide them to the layer of the app:
 * `Layer.provide(BrickLive, Layer.succeed(RecordingHooks)({ onRecorded: wake }))`.
 *
 * "Once" counts the outermost `runInTransaction`. Events emitted one by one in
 * a transaction opened with drizzle's own `db.transaction` run the hooks for each.
 */
export const RecordingHooks = Context.Reference<RecordingHooks>(
  "@brickkit/core/RecordingHooks",
  { defaultValue: () => ({}) },
);
