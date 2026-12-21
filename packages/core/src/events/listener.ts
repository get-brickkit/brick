import { Duration, Effect } from "effect";
import { handler, type AnyHandled } from "../handler";
import type { ErrorClasses } from "../errors";
import { decodePayload, isEventRef, type EventRef } from "./catalog";
import type {
  EventDelivery,
  EventListener,
  ListenerFailure,
  RetryDecision,
  WorkflowEvent,
} from "./types";

type EventOn = EventRef<any> | readonly EventRef<any>[];
export type PayloadOf<O> =
  O extends EventRef<infer P>
    ? P
    : O extends readonly EventRef<infer P>[]
      ? P
      : never;

/** `TExtra` is what `run` receives beside the delivery, `TRun` what it returns, and the checks what else its type must be. */
export type ListenerConfig<
  TPayload,
  TOn = string | readonly string[],
  TErrors extends ErrorClasses = readonly [],
  TExtra = unknown,
  TRun = AnyHandled<void>,
  TCheck = unknown,
  TWorkflowCheck = unknown,
> = {
  name: string;
  on: TOn;
  maxAttempts?: number;
  /** The error classes `run` may fail with, so `retry` can tell them apart. */
  errors?: TErrors;
  /** Decides what a failure does next. Without it every failure retries until `maxAttempts`. */
  retry?: (error: ListenerFailure<TErrors>) => RetryDecision;
} & (
  | {
      run: ((delivery: EventDelivery<TPayload> & TExtra) => TRun) & TCheck;
      workflow?: false;
      /** Most deliveries of this listener that run at once in this process, across all its outboxes. A delivery past its claim timeout is interrupted to free its slot. Default: only `dispatch.batchSize` limits them. */
      concurrency?: number;
      /** How long a delivery may run before another dispatcher claims it again (`"5 minutes"`). Default: the dispatcher's `claimTimeoutMs`, 60 seconds. */
      claimTimeout?: Duration.Input;
    }
  | {
      /** `run` is a durable workflow: see `EventListener.workflow`. It takes neither `concurrency` nor `claimTimeout`: its delivery ends once the run has started. */
      workflow: true;
      run: ((event: WorkflowEvent<TPayload> & TExtra) => TRun) & TWorkflowCheck;
      concurrency?: never;
      claimTimeout?: never;
    }
);

/**
 * Define a listener: an Effect that runs for each event it listens for, after
 * the write that caused the event has been committed. Pass it to
 * `Brick.App({ events: { listeners } })`. A listener that belongs to a service is
 * declared with `service.listener` instead, which needs no such list.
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
 * A listener can declare `errors`, as an action does, and fail with them.
 * `retry(error)` then picks `"retry"` or `"dead"` from the error, which it
 * tells apart by `_tag`; anything not declared arrives as `{ _tag: "UnknownFailure", message, cause }`.
 *
 * @param config - `name` (unique; it is part of each delivery's id), `on` (a
 * declared event such as `orders.shipped`, which types the payload, or an event
 * name; or a list of either; a trailing `*` matches a prefix, as in `user.*`),
 * `run` (an Effect, or a generator that yields them), and optionally `maxAttempts`,
 * `concurrency` (most deliveries running at once in this process; a delivery
 * past its claim timeout is interrupted), `claimTimeout` (how long a delivery
 * may run before another dispatcher claims it again; a Duration, default 60
 * seconds), `errors` and `retry`. A `workflow: true` listener takes neither
 * `concurrency` nor `claimTimeout`.
 * @returns The listener.
 * @throws When the name is empty or contains `:`, `on` is empty, or
 * `maxAttempts` or `concurrency` is not a positive integer, `claimTimeout`
 * is not a positive finite duration, or `workflow` is true with `concurrency`
 * or `claimTimeout`.
 * @example
 * const welcome = defineListener({
 *   name: "welcome-email",
 *   on: "user.create",
 *   run: ({ payload, deliveryId }) =>
 *     Mailer.use((mailer) => mailer.sendWelcome(payload.email, deliveryId)),
 * });
 *
 * export default Brick.App({ services, layer, events: { listeners: [welcome] } });
 */
export function defineListener<
  const TOn extends EventOn,
  const TErrors extends ErrorClasses = readonly [],
>(
  config: ListenerConfig<PayloadOf<TOn>, TOn, TErrors>,
): EventListener<PayloadOf<TOn>>;
export function defineListener<
  TPayload = any,
  const TErrors extends ErrorClasses = readonly [],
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
  // A generator `run` runs as `Effect.fn("<name>")`, inside the delivery's `listener <name>` span.
  const run = handler(config.name, config.run);
  return Object.freeze({
    name: config.name,
    on: Object.freeze(on),
    run: (delivery: EventDelivery) => {
      const ref = refs.get(delivery.name);
      return ref
        ? Effect.flatMap(decodePayload(ref, delivery.payload), (payload) =>
            run({ ...delivery, payload } as never),
          )
        : run(delivery as never);
    },
    ...(config.workflow ? { workflow: true } : {}),
    ...(config.errors ? { errors: config.errors } : {}),
    ...(config.retry ? { retry: config.retry } : {}),
    ...(config.maxAttempts !== undefined
      ? { maxAttempts: config.maxAttempts }
      : {}),
    ...(config.concurrency !== undefined
      ? { concurrency: config.concurrency }
      : {}),
    ...(config.claimTimeout !== undefined
      ? { claimTimeout: config.claimTimeout }
      : {}),
  });
}

/**
 * @throws When the name is empty or contains `:`, `on` is empty, `maxAttempts`
 * or `concurrency` is not a positive integer, `claimTimeout` is not a positive
 * finite duration, `run` is not a function, or `workflow` is true with
 * `concurrency` or `claimTimeout`.
 */
export function validateListener(listener: EventListener): void {
  const { name, on, maxAttempts, concurrency, claimTimeout, run, workflow } =
    listener;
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
  if (
    concurrency !== undefined &&
    (!Number.isInteger(concurrency) || concurrency < 1)
  )
    throw new Error(
      `Event listener '${name}': concurrency must be a positive integer`,
    );
  if (claimTimeout !== undefined && !(claimTimeoutMs(claimTimeout) > 0))
    throw new Error(
      `Event listener '${name}': claimTimeout must be a positive, finite duration`,
    );
  if (typeof run !== "function")
    throw new Error(`Event listener '${name}': run must be a function`);
  if (workflow !== undefined && typeof workflow !== "boolean")
    throw new Error(`Event listener '${name}': workflow must be true or false`);
  // A workflow listener's delivery ends once its run has started: nothing to cap or to time.
  for (const [option, value] of [
    ["concurrency", concurrency],
    ["claimTimeout", claimTimeout],
  ] as const)
    if (workflow && value !== undefined)
      throw new Error(
        `Event listener '${name}': ${option} does not apply to a workflow listener`,
      );
}

/** A listener's `claimTimeout` in milliseconds, or `NaN` when it is not a finite duration. */
export function claimTimeoutMs(input: Duration.Input): number {
  try {
    const duration = Duration.fromInputUnsafe(input);
    return Duration.isFinite(duration)
      ? Math.ceil(Duration.toMillis(duration))
      : NaN;
  } catch {
    return NaN;
  }
}
