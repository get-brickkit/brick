import { Duration, Effect, Option } from "effect";
import { handler, type AnyHandled } from "../handler";
import type { ErrorClasses } from "../errors";
import type { RateLimit } from "../rate-limit";
import { DURABLE, durableOf, type DurableRun } from "../durable";
import { rejectWorkflowOption } from "../guard";
import { decodePayload, isEventRef, type EventRef } from "./catalog";
import type {
  EventDelivery,
  EventListener,
  ListenerFailure,
  RetryDecision,
} from "./types";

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
  TGiven = never,
> = {
  name: string;
  on: TOn;
  maxAttempts?: number;
  /** The error classes `run` may fail with, so `retry` can tell them apart. */
  errors?: TErrors;
  /** Decides what a failure does next. Without it every failure retries until `maxAttempts`. */
  retry?: (error: ListenerFailure<TErrors>) => RetryDecision;
  /**
   * Runs for each delivery. With `durable(run)` of `@brickkit/workflows` it is a
   * durable workflow, without `attempt`: see `EventListener.workflow`.
   */
  run: DurableRun<EventDelivery<TPayload> & TExtra, TRun, TGiven> & TCheck;
  /** Most deliveries of this listener that run at once in this process, across all its outboxes. Default: only `dispatch.batchSize` limits them. Not for a durable `run`, as `rateLimit` and `claimTimeout`: its delivery ends once the workflow has started. */
  concurrency?: PlainOnly<TGiven, number>;
  /** Most deliveries of this listener that start per window, counted in the `storage` of the service or the app: across processes when they share it, as with `redis()`. Default: no limit. */
  rateLimit?: PlainOnly<TGiven, Pick<RateLimit, "max" | "windowMs">>;
  /** How long a delivery may run before it is interrupted and can be claimed again (`"5 minutes"`). Default: the dispatcher's `claimTimeoutMs`, 60 seconds. */
  claimTimeout?: PlainOnly<TGiven, Duration.Input>;
};

/** `T` for a `run` that is not durable, which is the one given nothing. */
type PlainOnly<TGiven, T> = 0 extends 1 & TGiven
  ? T
  : [TGiven] extends [never]
    ? T
    : never;

/**
 * Makes the listener that `service.listener` keeps.
 *
 * @throws When the name is empty or contains `:`, `on` is empty, or
 * `maxAttempts`, `concurrency` or a number of `rateLimit` is not a positive
 * integer, `claimTimeout` is not a positive finite duration, or `run` is
 * durable with `concurrency`, `rateLimit` or `claimTimeout`.
 */
export function makeListener(
  config: ListenerConfig<
    any,
    unknown,
    any,
    unknown,
    AnyHandled<void>,
    unknown,
    any
  >,
): EventListener {
  rejectWorkflowOption(`Event listener '${config.name}'`, config);
  const durable = durableOf(config.run, "Listener");
  const workflow = durable ? true : undefined;
  const items = (Array.isArray(config.on) ? config.on : [config.on]) as (
    | string
    | EventRef
  )[];
  const on = items.map((item) => (isEventRef(item) ? item.name : item));
  validateListener({ ...config, on, workflow } as unknown as EventListener);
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
            run({ ...delivery, payload }),
          )
        : run(delivery);
    },
    workflow,
    ...(durable && { [DURABLE]: durable }),
    errors: config.errors,
    retry: config.retry,
    maxAttempts: config.maxAttempts,
    concurrency: config.concurrency,
    rateLimit: config.rateLimit,
    claimTimeout: config.claimTimeout,
  });
}

/**
 * @throws When the name is empty or contains `:`, `on` is empty, `maxAttempts`,
 * `concurrency` or a number of `rateLimit` is not a positive integer,
 * `claimTimeout` is not a positive finite duration, `run` is not a function, or
 * it is durable with `concurrency`, `rateLimit` or `claimTimeout`.
 */
function validateListener(listener: EventListener): void {
  const { name, on, maxAttempts, concurrency, claimTimeout, run, workflow } =
    listener;
  const { rateLimit } = listener;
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
  if (
    rateLimit !== undefined &&
    ![rateLimit?.max, rateLimit?.windowMs].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    )
  )
    throw new Error(
      `Event listener '${name}': rateLimit needs max and windowMs as positive integers`,
    );
  for (const option of Object.keys(rateLimit ?? {}))
    if (option !== "max" && option !== "windowMs")
      throw new Error(
        `Event listener '${name}': \`${option}\` would be ignored in its rateLimit, which takes only max and windowMs`,
      );
  if (claimTimeout !== undefined && !(claimTimeoutMs(claimTimeout) > 0))
    throw new Error(
      `Event listener '${name}': claimTimeout must be a positive, finite duration`,
    );
  if (typeof run !== "function")
    throw new Error(`Event listener '${name}': run must be a function`);
  // A workflow listener's delivery ends once its run has started: nothing to cap or to time.
  for (const [option, value] of [
    ["concurrency", concurrency],
    ["rateLimit", rateLimit],
    ["claimTimeout", claimTimeout],
  ] as const)
    if (workflow && value !== undefined)
      throw new Error(
        `Event listener '${name}': ${option} does not apply to a workflow listener`,
      );
}

/** A listener's `claimTimeout` in milliseconds, or `NaN` when it is not a finite duration. */
export function claimTimeoutMs(input: Duration.Input): number {
  const duration = Option.getOrUndefined(Duration.fromInput(input));
  return duration && Duration.isFinite(duration)
    ? Math.ceil(Duration.toMillis(duration))
    : NaN;
}
