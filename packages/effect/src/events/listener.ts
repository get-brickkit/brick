import { Effect } from "effect";
import { handler, type AnyHandled } from "../handler";
import {
  errorHelpers,
  type ErrorDefinitions,
  type ErrorHelpers,
} from "../action";
import { decodePayload, isEventRef, type EventRef } from "./catalog";
import type {
  EventDelivery,
  EventListener,
  ListenerFailure,
  RetryDecision,
  WorkflowEvent,
} from "./types";

type EventOn = EventRef<any> | readonly EventRef<any>[];
type PayloadOf<O> =
  O extends EventRef<infer P>
    ? P
    : O extends readonly EventRef<infer P>[]
      ? P
      : never;

type ListenerConfig<
  TPayload,
  TOn = string | readonly string[],
  TErrors extends ErrorDefinitions = {},
> = {
  name: string;
  on: TOn;
  maxAttempts?: number;
  /** Errors `run` may fail with through `error.CODE()`. */
  errors?: TErrors;
  /** Decides what a failure does next. Without it every failure retries until `maxAttempts`. */
  retry?: (error: ListenerFailure<TErrors>) => RetryDecision;
} & (
  | {
      run: (
        delivery: EventDelivery<TPayload>,
        helpers: { error: ErrorHelpers<TErrors> },
      ) => AnyHandled<void>;
      workflow?: false;
    }
  | {
      /** `run` is a durable workflow: see `EventListener.workflow`. */
      workflow: true;
      run: (
        event: WorkflowEvent<TPayload>,
        helpers: { error: ErrorHelpers<TErrors> },
      ) => AnyHandled<void>;
    }
);

/**
 * Define a listener: an Effect that runs for each event it listens for, after
 * the write that caused the event has been committed. Pass it to
 * `brick({ events: { listeners } })`.
 *
 * It runs in the process that delivers events, with the services of the app's
 * layer. Delivery is at least once. A listener that fails is retried later with
 * a growing delay, then parked as dead, so it can run again for the same event:
 * use `delivery.deliveryId` to make its work idempotent.
 *
 * With `workflow: true`, `run` is a durable workflow on the app's
 * `WorkflowEngine` (put `workflowEngine(database)` in the app's `layer`): it
 * receives the delivery without `attempt`, may use `Activity`, `DurableClock`
 * and `DurableDeferred`, and a restart resumes it where it stopped. A delivery
 * counts as done once its run has started, and starts one run however often it
 * is tried: the run is named after the delivery id. The workflow retries its
 * own steps, so a failure of `run` is logged and does not retry the delivery.
 *
 * A listener can declare `errors`, as an action does, and fail with them through
 * `error.CODE()`. `retry(error)` then picks `"retry"` or `"dead"` from the typed
 * `error.code`; anything not declared arrives as `{ code: "UNKNOWN", cause }`.
 *
 * @param config - `name` (unique; it is part of each delivery's id), `on` (a
 * declared event such as `orders.shipped`, which types the payload, or an event
 * name; or a list of either; a trailing `*` matches a prefix, as in `user.*`),
 * `run` (an Effect, or a generator that yields them), and optionally `maxAttempts`, `errors` and `retry`.
 * @returns The listener.
 * @throws When the name is empty or contains `:`, `on` is empty, or
 * `maxAttempts` is not a positive integer.
 * @example
 * const welcome = defineListener({
 *   name: "welcome-email",
 *   on: "user.create",
 *   run: ({ payload, deliveryId }) =>
 *     Mailer.use((mailer) => mailer.sendWelcome(payload.email, deliveryId)),
 * });
 *
 * export default brick({ services, layer, events: { listeners: [welcome] } });
 */
export function defineListener<
  const TOn extends EventOn,
  const TErrors extends ErrorDefinitions = {},
>(
  config: ListenerConfig<PayloadOf<TOn>, TOn, TErrors>,
): EventListener<PayloadOf<TOn>>;
export function defineListener<
  TPayload = any,
  const TErrors extends ErrorDefinitions = {},
>(
  config: ListenerConfig<
    TPayload,
    string | EventRef<any> | readonly (string | EventRef<any>)[],
    TErrors
  >,
): EventListener<TPayload>;
export function defineListener(
  config: ListenerConfig<any, unknown, any>,
): EventListener {
  const items = (Array.isArray(config.on) ? config.on : [config.on]) as (
    | string
    | EventRef
  )[];
  const on = items.map((item) => (isEventRef(item) ? item.name : item));
  validateListener({ ...config, on } as unknown as EventListener);
  const refs = new Map(
    items.filter(isEventRef).map((ref) => [ref.name, ref] as const),
  );
  const helpers = errorHelpers(config.errors);
  // A generator `run` runs as `Effect.fn("listener <name>")`.
  const run = handler(`listener ${config.name}`, config.run);
  return Object.freeze({
    name: config.name,
    on: Object.freeze(on),
    run: (delivery: EventDelivery) => {
      const ref = refs.get(delivery.name);
      return ref
        ? Effect.flatMap(decodePayload(ref, delivery.payload), (payload) =>
            run({ ...delivery, payload } as never, { error: helpers }),
          )
        : run(delivery as never, { error: helpers });
    },
    ...(config.workflow ? { workflow: true } : {}),
    ...(config.errors ? { errors: config.errors } : {}),
    ...(config.retry ? { retry: config.retry } : {}),
    ...(config.maxAttempts !== undefined
      ? { maxAttempts: config.maxAttempts }
      : {}),
  });
}

/**
 * @throws When the name is empty or contains `:`, `on` is empty, `maxAttempts`
 * is not a positive integer, or `run` is not a function.
 */
export function validateListener(listener: EventListener): void {
  const { name, on, maxAttempts, run, workflow } = listener;
  if (typeof name !== "string" || !name)
    throw new Error("An event listener needs a name");
  // A listener's name ends its delivery ids: see `deliveryId`.
  if (name.includes(":"))
    throw new Error(`Event listener name '${name}' must not contain ':'`);
  if (
    !Array.isArray(on) ||
    !on.length ||
    on.some((pattern) => !pattern || typeof pattern !== "string")
  )
    throw new Error(`Event listener '${name}' listens for nothing`);
  if (
    maxAttempts !== undefined &&
    (!Number.isInteger(maxAttempts) || maxAttempts < 1)
  )
    throw new Error(
      `Event listener '${name}': maxAttempts must be a positive integer`,
    );
  if (typeof run !== "function")
    throw new Error(`Event listener '${name}': run must be a function`);
  if (workflow !== undefined && typeof workflow !== "boolean")
    throw new Error(`Event listener '${name}': workflow must be true or false`);
}
