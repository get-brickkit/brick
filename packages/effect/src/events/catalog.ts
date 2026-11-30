import { Effect, Schema } from "effect";
import type { AnySchema } from "../action";
import { sensitivePointer } from "../sensitive";

/**
 * One declared event. Pass it to `defineListener({ on })` for a typed payload,
 * or to `emitEvent` for a checked one.
 */
export interface EventRef<TPayload = unknown> {
  /** The event name on the wire: `<service>.<event>`, such as `orders.shipped`. */
  readonly name: string;
  readonly service: string;
  readonly schema: AnySchema;
  /** Type-level only: the payload this event carries. */
  readonly __payload?: TPayload;
}

/** The events of a catalog: one `EventRef` per entry. */
export type EventRefs<C extends Record<string, AnySchema>> = {
  readonly [K in keyof C & string]: EventRef<C[K]["Type"]>;
};

export function isEventRef(value: unknown): value is EventRef {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as EventRef).name === "string" &&
    typeof (value as EventRef).service === "string" &&
    ["object", "function"].includes(typeof (value as EventRef).schema)
  );
}

/**
 * Declare the events a service emits, with the schema of each payload.
 * Listeners that take one of them get a typed payload, and `emitEvent` checks
 * the payload against its schema.
 *
 * @param service - The service the events belong to: their names are `<service>.<event>`.
 * @param catalog - A payload schema per event, named like `shipped` or `itemAdded`.
 * @throws When an event name is not a plain name, a payload is not a schema, or it marks a field `Sensitive`.
 * @example
 * const events = defineEvents("orders", {
 *   shipped: Schema.Struct({ id: Schema.String, trackingId: Schema.String }),
 * });
 * // events.shipped.name === "orders.shipped"
 */
export function defineEvents<const C extends Record<string, AnySchema>>(
  service: string,
  catalog: C,
): EventRefs<C> {
  const refs: Record<string, EventRef> = Object.create(null);
  for (const [key, schema] of Object.entries(catalog)) {
    if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(key))
      throw new Error(
        `Event "${key}" in service "${service}" must be a plain name such as shipped or itemAdded`,
      );
    if (!Schema.isSchema(schema))
      throw new Error(
        `Event "${service}.${key}" needs a payload schema, such as Schema.Struct({ ... })`,
      );
    const at = sensitivePointer(schema);
    if (at)
      throw new Error(
        `Event "${service}.${key}" payload marks '${at}' Sensitive, which event payloads do not support yet; carry an id and load the secret in the listener`,
      );
    refs[key] = Object.freeze({ name: `${service}.${key}`, service, schema });
  }
  return Object.freeze(refs) as EventRefs<C>;
}

/**
 * The payload as JSON, checked against the event's schema.
 *
 * @throws (as a defect) When the payload does not match.
 */
export const encodePayload = (ref: EventRef, payload: unknown) =>
  Schema.encodeUnknownEffect(Schema.toCodecJson(ref.schema))(payload, {
    errors: "all",
  }).pipe(
    Effect.catch((error) =>
      Effect.die(
        new Error(
          `Event "${ref.name}" payload does not match its schema: ${error.message}`,
        ),
      ),
    ),
  );

/** The payload of a delivery, decoded with the event's schema. */
export const decodePayload = (ref: EventRef, payload: unknown) =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(ref.schema))(payload);
