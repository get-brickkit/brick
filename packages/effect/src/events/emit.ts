import { Effect, Option } from "effect";
import { encodePayload, type EventRef } from "./catalog";
import { Events } from "./hub";

/**
 * Record an event of your own from an action, a tool or a hook. Listeners get it
 * as they get a generated CRUD event, with the payload you give.
 *
 * The event is committed in a transaction of its own, unless you are inside one
 * (`runInTransaction`, or drizzle's `db.transaction`): then it joins that one and
 * is committed, or rolled back, with your writes, and delivered once the outermost
 * transaction has committed (never before it, never when it rolls back).
 * Nothing is recorded when no listener wants the event.
 *
 * Needs the app's `events` option. It fails as a defect when `ctx.db` is not the
 * database of a service with an outbox table, when the app has no `events`, or
 * when the payload does not match the schema of a declared event.
 *
 * @param ctx - The action context: its `db` finds the service's outbox, and its
 * `traceId` follows the event to its listeners.
 * @param event - A declared event, such as `orderEvents.shipped`, whose payload
 * is typed and checked against its schema; or an event name such as
 * `orders.refunded`.
 * @param payload - JSON data for the listeners.
 * @param options - `source`: what emitted it, shown to listeners.
 * @example
 * refund: orders.action({
 *   name: "refund",
 *   execute: ({ ctx, input }) =>
 *     Effect.gen(function* () {
 *       yield* ctx.db.update(orders).set({ status: "refunded" }).where(eq(orders.id, input.id));
 *       yield* emitEvent(ctx, orderEvents.refunded, { id: input.id });
 *     }),
 * });
 */
export function emitEvent<TPayload>(
  ctx: { db?: unknown; traceId?: string },
  event: EventRef<TPayload>,
  payload: NoInfer<TPayload>,
  options?: { source?: string },
): Effect.Effect<void>;
export function emitEvent(
  ctx: { db?: unknown; traceId?: string },
  name: string,
  payload: unknown,
  options?: { source?: string },
): Effect.Effect<void>;
export function emitEvent(
  ctx: { db?: unknown; traceId?: string },
  event: string | EventRef,
  payload: unknown,
  options: { source?: string } = {},
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const name = typeof event === "string" ? event : event.name;
    const hub = Option.getOrUndefined(yield* Effect.serviceOption(Events));
    if (!hub?.records(ctx.db))
      return yield* Effect.die(
        new Error(
          `Cannot emit '${name}': ${hub ? "ctx.db is not the database of a service with an outbox table" : "the app has no events"}`,
        ),
      );
    const json =
      typeof event === "string"
        ? payload
        : yield* encodePayload(event, payload);
    yield* hub.transaction(
      ctx.db,
      { traceId: ctx.traceId, source: options.source },
      (_tx, record) =>
        record(name, json, { encoded: typeof event !== "string" }),
    );
  }).pipe(Effect.catch((error) => Effect.die(error)));
}
