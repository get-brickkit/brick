import { Effect, Option } from "effect";
import { CurrentCall } from "../context";
import { encodePayload, type EventRef } from "./catalog";
import { ProcessRole } from "../role";
import { API_WITHOUT_LISTENERS, Events } from "./hub";

/**
 * Record an event of your own from an action, a tool, a hook or a listener.
 * Listeners get it as they get a generated CRUD event, with the payload you give.
 *
 * It reads what it needs from the Effect context, so there is no `ctx` to pass.
 * In a call it records in the outbox of the service's own database, and the
 * call's `traceId` follows the event to its listeners. Outside a call, such as
 * in a listener or in `app.runPromise`, it records in the outbox its event name
 * belongs to: the app's only one, or that of the service whose name the event
 * starts with.
 *
 * The event is committed in a transaction of its own, unless you are inside one
 * (`runInTransaction`, or drizzle's `db.transaction`): then it joins that one and
 * is committed, or rolled back, with your writes, and delivered once the outermost
 * transaction has committed (never before it, never when it rolls back).
 * Nothing is recorded when no listener wants the event.
 *
 * It fails as a defect when no database with an outbox table can take the event,
 * when it runs outside an app, when the app has the role `api` and no listener,
 * schedule or `events` option, or when the service that records it declares
 * events and the name or the payload does not match one of them.
 *
 * @param event - A declared event, such as `orderEvents.shipped`, whose payload
 * is typed and checked against its schema; or an event name such as
 * `orders.refunded`.
 * @param payload - JSON data for the listeners.
 * @param options - `source`: what emitted it, shown to listeners.
 * @example
 * refund: orders.action({
 *   name: "refund",
 *   execute: function* ({ ctx, input }) {
 *     yield* ctx.db.update(orders).set({ status: "refunded" }).where(eq(orders.id, input.id));
 *     yield* emitEvent(orderEvents.refunded, { id: input.id });
 *   },
 * });
 */
export function emitEvent<TPayload>(
  event: EventRef<TPayload>,
  payload: NoInfer<TPayload>,
  options?: { source?: string },
): Effect.Effect<void>;
export function emitEvent(
  name: string,
  payload: unknown,
  options?: { source?: string },
): Effect.Effect<void>;
export function emitEvent(
  event: string | EventRef,
  payload: unknown,
  options: { source?: string } = {},
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const name = typeof event === "string" ? event : event.name;
    const hub = Option.getOrUndefined(yield* Effect.serviceOption(Events));
    const call = yield* Effect.service(CurrentCall);
    const db = hub?.records(call?.db) ? call?.db : hub?.recorderFor(name);
    if (!hub || db === undefined) {
      const role = yield* Effect.serviceOption(ProcessRole);
      return yield* Effect.die(
        new Error(
          `Cannot emit '${name}': ${hub ? "no database with an outbox table takes it (the service's database needs outboxTable(), and with several databases the event name must start with the service that owns it)" : Option.contains(role, "api") ? API_WITHOUT_LISTENERS : "the app has no events (a service's database needs outboxTable(), and outside a call the Effect must run in app.runPromise)"}`,
        ),
      );
    }
    const json =
      typeof event === "string"
        ? payload
        : yield* encodePayload(event, payload);
    yield* hub.transaction(
      db,
      { traceId: call?.traceId, source: options.source },
      (_tx, record) =>
        record(name, json, { encoded: typeof event !== "string" }),
    );
  }).pipe(Effect.orDie);
}
