import type { Duration, Effect } from "effect";
import type { DurableWork } from "../durable";
import type { ErrorClasses } from "../errors";
import type { RateLimit } from "../rate-limit";

/** An event, as it was recorded. It is the same for every listener of it. */
export interface EventEnvelope<TPayload = unknown> {
  /** Unique per event. Every listener's delivery of the event shares it. */
  id: string;
  /** The event name, such as `orders.shipped`. */
  name: string;
  /** What happened. JSON data. */
  payload: TPayload;
  /** When it happened, as an ISO timestamp. */
  occurredAt: string;
  /** The trace of the request that caused it, so a listener continues the same trace. */
  traceId?: string;
  /** What emitted it, shown to listeners. */
  source?: string;
}

/** One listener's delivery of an event: the envelope, plus which listener it is for and which attempt this is. */
export interface EventDelivery<
  TPayload = unknown,
> extends EventEnvelope<TPayload> {
  /** The name of the listener this delivery is for. */
  listener: string;
  /**
   * `<event id>:<listener>`. It is the same on every retry, so a listener can use
   * it to avoid doing the work twice: delivery is at least once.
   */
  deliveryId: string;
  /** 1 on the first try, 2 on the first retry, and so on. */
  attempt: number;
}

/**
 * What a workflow listener's `run` receives: the delivery, without `attempt`,
 * because one delivery starts one run however many times it is tried.
 */
export type WorkflowEvent<TPayload = unknown> = Omit<
  EventDelivery<TPayload>,
  "attempt"
>;

/**
 * The CRUD events of a resource called `user`, by operation. Listeners of
 * `user.create`, `user.update` and `user.delete` receive these payloads.
 */
export type CrudEventPayload<TRow = Record<string, unknown>> =
  | { id: unknown; row: TRow }
  | { id: unknown; before: TRow; after: TRow };

/**
 * What `retry` receives: one member per error the listener declares, or the
 * fallback for anything else it failed with.
 */
export type ListenerFailure<TErrors extends ErrorClasses> =
  | InstanceType<TErrors[number]>
  | { _tag: "UnknownFailure"; message: string; cause: unknown };

/** What a listener's `retry` decides: try again later, or park the delivery as dead now. */
export type RetryDecision = "retry" | "dead";

/** A listener: an Effect that runs when an event it listens for has been recorded. */
export interface EventListener<TPayload = any> extends DurableWork {
  /** Unique among the app's listeners. It is part of each delivery's id. */
  readonly name: string;
  /**
   * The event names to listen for. A trailing `*` matches a prefix (`orders.*`),
   * and `*` alone matches every event.
   */
  readonly on: readonly string[];
  /**
   * Runs in the dispatching process for each delivery, with the services of the
   * app's layer. Failing retries the delivery with a growing delay.
   */
  readonly run: (
    delivery: EventDelivery<TPayload>,
  ) => Effect.Effect<void, unknown, any>;
  /**
   * `run` is a durable workflow on the app's `WorkflowEngine`, made with
   * `durable(run)`: it may use `Activity`, `DurableClock` and `DurableDeferred`,
   * and a restart resumes it.
   * The delivery counts as done once its run has started; the workflow retries
   * its own steps from there.
   */
  readonly workflow?: boolean;
  /** The typed errors `run` can fail with; `retry` receives them as a `ListenerFailure`. */
  readonly errors?: ErrorClasses;
  /**
   * Decides what a failed delivery does next. Without it, every failure retries
   * until `maxAttempts`. It cannot extend the attempts: `"retry"` still parks the
   * delivery as dead once they run out.
   */
  readonly retry?: (error: ListenerFailure<any>) => RetryDecision;
  /** Attempts before the delivery is parked as dead, one that never finished included. Defaults to the dispatcher's. */
  readonly maxAttempts?: number;
  /**
   * Most deliveries of this listener that run at once in this process, across
   * every outbox it delivers from. Without it only `dispatch.batchSize` limits
   * them. The cap is per process, not across processes: each process that
   * delivers events runs up to this many. A cap above `batchSize` has no effect.
   *
   * Not for durable listeners.
   */
  readonly concurrency?: number;
  /**
   * Starts at most `max` deliveries of this listener per `windowMs`, for a
   * service that limits how often it is called. A fixed window, counted in the
   * `storage` of the listener's service, else the app's: over every process with
   * `redis()`, in each process with `memory()`. A retry counts like a first try.
   * A delivery that waits for the next window stays `pending`, and uses no attempt.
   *
   * Not for durable listeners.
   */
  readonly rateLimit?: Pick<RateLimit, "max" | "windowMs">;
  /**
   * How long a delivery of this listener may run, as a Duration (`"5 minutes"`).
   * Defaults to the dispatcher's `claimTimeoutMs`. One still running then is
   * interrupted, with a warning in the log, and the delivery is tried again while
   * it has attempts left. Every process that delivers from the outbox must have
   * the same value, or the one with the shorter timeout takes the delivery over
   * early. Not for durable listeners.
   */
  readonly claimTimeout?: Duration.Input;
}

/** How the dispatcher delivers recorded events. */
export interface DispatchOptions {
  /**
   * Whether to look for due deliveries on a timer, and right after a commit.
   * Default `true`. With `false`, deliveries run only when something calls
   * `app.events.drain()`: a cron job, a worker you drive yourself, or a test.
   */
  timer?: boolean;
  /** How often to look for deliveries that are due, in milliseconds. Default 1000. */
  intervalMs?: number;
  /** Most deliveries that run at once in this process, for each outbox. Default 50. */
  batchSize?: number;
  /** Attempts before a delivery is parked as dead. Default 8. */
  maxAttempts?: number;
  /** How long a claimed delivery may run before it is interrupted and can be claimed again, in milliseconds. Default 60000. A listener's own `claimTimeout` replaces it. */
  claimTimeoutMs?: number;
  /** Longest delay before a retry, in milliseconds. A random part of up to half of it comes on top. Default 300000. */
  maxBackoffMs?: number;
  /** How long delivered rows are kept, in milliseconds. Default 86400000 (one day). 0 keeps none. */
  retainDeliveredMs?: number;
}

/** The `events` option of `Brick.App()`. */
export interface EventsOptions {
  /**
   * Whether this process delivers recorded events and runs schedules. `true`
   * (the default) starts a dispatcher with the default settings, an object
   * tunes it, and `false` only records events, for an app whose events are
   * delivered by another process.
   */
  dispatch?: boolean | DispatchOptions;
}
