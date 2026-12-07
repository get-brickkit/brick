import { Effect, Schema } from "effect";
import type { AnySchema } from "../action";
import { omittingUndefined } from "../omit-undefined";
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
  /** The plugin that declared it, for events a `definePlugin` adds. */
  readonly plugin?: string;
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
  omittingUndefined((value) =>
    Schema.encodeUnknownEffect(Schema.toCodecJson(ref.schema))(value, {
      errors: "all",
    }),
  )(payload).pipe(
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

/** The writes a resource's CRUD events report. Payloads are `CrudEventPayload`. */
export const CRUD_EVENT_OPERATIONS = ["create", "update", "delete"] as const;
export type CrudEventOperation = (typeof CRUD_EVENT_OPERATIONS)[number];

/** The event a CRUD write records: `<resource>.<operation>`. */
export const crudEventName = (
  resource: string,
  operation: CrudEventOperation,
): string => `${resource}.${operation}`;

/** The `source` of a resource's events: `<service>.<resource>`. */
export const crudEventSource = (service: string, resource: string): string =>
  `${service}.${resource}`;

/** Whether `name` is the CRUD event of one of `resources`. */
export function isCrudEvent(
  name: string,
  resources: readonly string[],
): boolean {
  const dot = name.indexOf(".");
  return (
    dot > 0 &&
    (CRUD_EVENT_OPERATIONS as readonly string[]).includes(
      name.slice(dot + 1),
    ) &&
    resources.includes(name.slice(0, dot))
  );
}

/** What a service with a catalog checks before recording an event. */
export interface EventChecker {
  readonly name: string;
  readonly events: Readonly<Record<string, EventRef>>;
  /** Whether the service declared a catalog at all. */
  readonly hasCatalog: boolean;
  listResources(): readonly { name: string }[];
}

/**
 * Check an event against the catalog of the service recording it. Without a
 * catalog any name goes. With one, the name must be `<service>.<event>` from it
 * (a payload not yet encoded is checked against its schema, and returned as
 * JSON) or a CRUD event of one of the service's resources
 * (`<resource>.create|update|delete`).
 *
 * @param encoded - The payload is JSON already, from `encodePayload`.
 * @returns The payload to record.
 * @throws (as a defect) When the name is not declared or the payload does not match.
 */
export function checkEvent(
  service: EventChecker,
  name: string,
  payload: unknown,
  encoded = false,
): Effect.Effect<unknown> {
  const prefix = `${service.name}.`;
  const ref = name.startsWith(prefix)
    ? service.events[name.slice(prefix.length)]
    : undefined;
  if (ref)
    return encoded ? Effect.succeed(payload) : encodePayload(ref, payload);
  if (
    !service.hasCatalog ||
    isCrudEvent(
      name,
      service.listResources().map((resource) => resource.name),
    )
  )
    return Effect.succeed(payload);
  return Effect.die(
    new Error(
      `Event "${name}" is not in the event catalog of service "${service.name}" (declared: ${
        Object.values(service.events)
          .map((declared) => declared.name)
          .join(", ") || "none"
      })`,
    ),
  );
}
