import { Context, Effect, Layer, Option, Scope, Semaphore } from "effect";
import type { GLOBAL_SYMBOL } from "../client/telemetry-names";
import { nowDate } from "../clock";
import type { ManagedRuntime } from "effect";
import type { AnyDatabaseHandle } from "../db";
import { DuplicateNameError } from "../errors";
import { increment } from "../rate-limit";
import { requireStorage, storageKey } from "../storage";
import { compareText } from "../compare-text";
import { checkEvent, type EventChecker } from "./catalog";
import { makeScheduler, type Scheduler } from "../schedules/scheduler";
import type { ScheduleState } from "../schedules/scheduler";
import { isScheduleTable, type ScheduleTable } from "../schedules/table";
import type { AnyService } from "../service";
import {
  makeDispatcher,
  makeSlots,
  type Deliverable,
  type Dispatcher,
  type Pacer,
  earliest,
  type DeadDelivery,
  type OutboxCounts,
  resolveDispatchOptions,
  unknownIndex,
} from "./dispatcher";
import { Execution, executionContext } from "./execution";
import { newEventId } from "./id";
import { RecordingHooks } from "./recording-hooks";
import { traceListenerDelivery, traceScheduleRun } from "../telemetry";
import { asRun } from "../told";
import {
  registerWorkflow,
  requireEngine,
  type WorkflowStarter,
} from "./workflow";
import { claimTimeoutMs } from "./listener";
import type { Schedule } from "../schedules/schedule";
import {
  isOutboxTable,
  outboxRows,
  OUTBOX_STATUSES,
  type OutboxTable,
} from "./outbox";
import {
  afterCommitOn,
  onTransactionCommitOnce,
  runInTransaction,
} from "./transaction";
import type { Role } from "../role";
import type { EventListener, EventsOptions } from "./types";
import { noteToolEvent, ofEvent, tell } from "../failures";

export function matchesEvent(pattern: string, name: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) return name.startsWith(pattern.slice(0, -1));
  return pattern === name;
}

/**
 * Records an event inside the transaction it was given. The event is committed
 * with the write, or not at all. A service with an event catalog records only
 * events from it, and checks their payloads; `encoded` says the payload is JSON
 * already.
 */
export type EventRecorder = (
  name: string,
  payload: unknown,
  options?: { readonly encoded?: boolean },
) => Effect.Effect<void>;

/** Who and what an event is recorded for. */
export interface EventContext {
  readonly traceId?: string | undefined;
  readonly source?: string | undefined;
  /** The service whose catalog checks the event. Defaults to the one that owns the database. */
  readonly service?: EventChecker | undefined;
}

/**
 * The events of a running app: who listens, where events are recorded, and the
 * dispatchers that deliver them. It is the `Events` service of the app's
 * runtime, which `emitEvent` and CRUD writes record through.
 */
export interface EventsHub {
  /** Whether any listener wants the event, so a write can skip recording one. */
  readonly wants: (name: string) => boolean;
  /** Whether `db` is the database of a service with an outbox table. */
  readonly records: (db: unknown) => boolean;
  /**
   * The database an event of this name is recorded in when no call names one:
   * the only one with an outbox table, else that of the service whose name the
   * event starts with. `undefined` when neither says.
   */
  readonly recorderFor: (name: string) => unknown;
  /**
   * Run `fn` in a database transaction on `db`. Events it records are committed
   * with whatever else it wrote, or not at all, and delivered after the commit.
   * Inside an open transaction it joins that one, and delivery follows the
   * outer commit.
   */
  readonly transaction: <A, E, R>(
    db: unknown,
    context: EventContext,
    fn: (tx: any, record: EventRecorder) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, unknown, R>;
  readonly start: Effect.Effect<void>;
  readonly stop: Effect.Effect<void>;
  readonly drain: Effect.Effect<number>;
  readonly counts: Effect.Effect<OutboxCounts>;
  readonly retryDead: (deliveryId?: string) => Effect.Effect<number>;
  readonly listDead: (limit?: number) => Effect.Effect<DeadDelivery[]>;
  readonly scheduler: Scheduler | undefined;
  /** For a host whose own queue and cron drive the app: see `@brickkit/core/host`. */
  readonly host: {
    readonly drain: Effect.Effect<number>;
    readonly fire: (name: string, at: Date) => Effect.Effect<boolean>;
    readonly nextAt: Effect.Effect<Date | undefined>;
  };
}

/** The events of the app, as an Effect service. */
export class Events extends Context.Service<Events, EventsHub>()(
  "@brickkit/core/Events",
) {}

// Shared by name: the CLI that stops the hubs may hold another copy of this package.
// The name is written out, as in `telemetry.ts`.
const STARTED = Symbol.for(
  "brickkit.events.started" satisfies typeof GLOBAL_SYMBOL.eventsStarted,
);
const startedHubs = ((globalThis as Record<symbol, unknown>)[STARTED] ??
  new Set()) as Set<{ stop(): Promise<void> }>;
(globalThis as Record<symbol, unknown>)[STARTED] = startedHubs;

/**
 * Stop every events hub started in this process, by any copy of Brick, and
 * wait for their deliveries. A hub that fails to stop does not cut the wait for
 * the others: the first failure is thrown once every hub is done.
 */
export async function stopAllEvents(): Promise<void> {
  const results = await Promise.allSettled(
    [...startedHubs].map((hub) => hub.stop()),
  );
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed) throw failed.reason;
}

/**
 * What an app's `events` option describes, as plain data. It goes in the app
 * definition, which is sent to the dev dashboard, so it holds no functions.
 */
export interface EventsDefinition {
  listeners: { name: string; on: string[]; kind: "handler" | "workflow" }[];
  dispatch: boolean;
  /** Names of the services whose writes record events. */
  recorders: string[];
  /** The app's schedules; absent when it has none. */
  schedules?: {
    name: string;
    kind: "handler" | "workflow";
    cron?: string;
    timeZone?: string;
    every?: number;
    enabled: boolean;
  }[];
}

/** What `app.events.schedules` offers: see and trigger the app's schedules. */
export interface ScheduleControl {
  /** Every schedule, with when it is next due and its last runs. */
  list(): Promise<ScheduleState[]>;
  /**
   * Run a schedule now, once, in whichever process runs the schedules. It
   * works with `enabled: false` too.
   *
   * @returns `false` when the schedule is running now, so nothing was started.
   * @throws When no schedule has that name.
   */
  trigger(name: string): Promise<boolean>;
  /** Run what is due now, and wait for it. For tests and workers driven by hand. @returns How many runs started. */
  drain(): Promise<number>;
}

/** `app.events`: the hub, as Promises on the app's runtime. */
export interface AppEvents {
  /**
   * Start delivering recorded events and running schedules from this process.
   * Does nothing if this process only records events (`dispatch: false`),
   * already started, or a stop is still waiting.
   */
  start(): Promise<void>;
  /** Stop delivering, and wait for the deliveries and runs that are going on. */
  stop(): Promise<void>;
  /**
   * Deliver everything that is due now and wait for it. For tests and for
   * workers that drive delivery themselves.
   *
   * Beside a running timer it leaves the deliveries of a listener with
   * `rateLimit` that became due after the call: the timer delivers them. With
   * `dispatch: { timer: false }` it delivers those too, while the window has room.
   *
   * @returns How many deliveries ran.
   */
  drain(): Promise<number>;
  /** How many rows are in each state, across the app's outbox tables. */
  counts(): Promise<OutboxCounts>;
  /**
   * Put parked deliveries back in line.
   *
   * @param deliveryId - One delivery. Omit it to retry every dead one.
   * @returns How many deliveries were put back.
   */
  retryDead(deliveryId?: string): Promise<number>;
  /**
   * The dead deliveries, newest first, across the app's outbox tables.
   *
   * @param limit - At most this many. 100 by default.
   */
  listDead(limit?: number): Promise<DeadDelivery[]>;
  /** The app's schedules, when it has any. Running them follows `start()` and `stop()`. */
  readonly schedules: ScheduleControl | undefined;
  /** The listeners and settings of `events`, as plain data: what `app.definition.events` holds. */
  describe(): EventsDefinition;
}

/** Another process delivers, and may have listeners this one did not load, so dropping the event would lose it. */
export const API_WITHOUT_LISTENERS =
  "this process has the role 'api', which leaves delivery to another process, and it loaded no listener, so the event would be lost. Load the listeners in every process that emits, or do not use the role 'api' for an app without listeners";

/** What the log says of an event that is lost when another process has a listener for it. */
const dropped = (name: string, role: Role) =>
  `[Brick] The event '${name}' was dropped. This process leaves delivery to another one (${role === "api" ? "its role is 'api'" : "events.dispatch is false"}), and it loaded no listener for the event. Brick records an event only for the listeners that the emitting process loaded, so a listener in the other process never gets it. Import the listener files in the entry that all processes share. If nothing listens to this event, nothing is lost. This is logged once for each event name.`;

/** How many event names `dropped` is logged for, so names made from ids fill neither the log nor the memory. */
const DROPPED_NAMES = 100;

const NO_OUTBOX =
  "ctx.db is not the database of a service with an outbox table (ctx.db must be the service's own database)";

/**
 * Wire an app's `events` option: check it, and make the layer that builds the
 * hub from the services' databases. The layer needs those databases and the app
 * layer in its context (`Layer.provideMerge`), and listeners and schedules run
 * with that context.
 *
 * @throws When two listeners or two schedules share a name, or the schedules
 * have no (or more than one) `scheduleTable()` among the services' databases.
 */
export function createEvents(
  options: EventsOptions & {
    /** The listeners and schedules of the services. */
    readonly listeners?: readonly EventListener[];
    readonly schedules?: readonly Schedule[];
    /** The app has nothing to deliver, in this process or another: an event is only checked. */
    readonly checksOnly?: boolean;
  },
  services: readonly AnyService[],
  telemetry = false,
  role: Role = "all",
) {
  const byName = new Map<string, EventListener>();
  for (const listener of options.listeners ?? []) {
    if (byName.has(listener.name))
      throw new DuplicateNameError(
        `Duplicate event listener '${listener.name}'`,
      );
    byName.set(listener.name, listener);
  }
  const schedules: readonly Schedule[] = options.schedules ?? [];
  const scheduleNames = new Set<string>();
  for (const schedule of schedules) {
    if (scheduleNames.has(schedule.name))
      throw new DuplicateNameError(`Duplicate schedule '${schedule.name}'`);
    scheduleNames.add(schedule.name);
  }
  // An `api` process only records events, as with `dispatch: false`.
  const dispatch =
    options.dispatch === false || role === "api"
      ? false
      : options.dispatch === true || options.dispatch === undefined
        ? {}
        : options.dispatch;

  // A listener in the process that delivers may want what this one drops. A platform that delivers
  // from its own queue (`timer: false`) runs the same app everywhere, so nothing is lost there.
  const mayLose =
    dispatch === false &&
    !options.checksOnly &&
    !(typeof options.dispatch === "object" && options.dispatch.timer === false);
  const named = new Set<string>();
  const noteDropped = (name: string) =>
    Effect.suspend(() => {
      if (!mayLose || named.has(name) || named.size >= DROPPED_NAMES)
        return Effect.void;
      named.add(name);
      return Effect.logWarning(dropped(name, role));
    });

  const tablesOf = <T>(handle: AnyDatabaseHandle, is: (v: unknown) => v is T) =>
    Object.values(handle.tables).find(is);
  const handles = [
    ...new Set(services.flatMap((s) => (s.database ? [s.database] : []))),
  ];
  const recording = handles.flatMap((handle) => {
    const table = tablesOf(handle, isOutboxTable);
    // The service whose name prefixes an event checks it; the last one checks the rest.
    const owners = services.filter((s) => s.database === handle);
    return table ? [{ handle, table, owners }] : [];
  });
  const recorderNames = services
    .filter((s) => s.database && tablesOf(s.database, isOutboxTable))
    .map((s) => s.name);
  if (recorderNames.length === 0 && byName.size > 0)
    console.warn(
      "[Brick] events are configured, but no service database has an outbox table. " +
        "Add outboxTable() to a database's tables so its writes can record events.",
    );

  let scheduleSource:
    | { handle: AnyDatabaseHandle; table: ScheduleTable }
    | undefined;
  if (schedules.length) {
    const found = new Map<ScheduleTable, AnyDatabaseHandle>();
    for (const handle of handles) {
      const table = tablesOf(handle, isScheduleTable);
      if (table && !found.has(table)) found.set(table, handle);
    }
    if (found.size !== 1)
      throw new Error(
        found.size
          ? "Brick: schedules need exactly one scheduleTable(), but several databases hold one."
          : "Brick: schedules keep their state in a scheduleTable(), and no service database holds one. Add scheduleTable() to a database's tables.",
      );
    const [[table, handle]] = [...found];
    scheduleSource = { handle, table };
  }

  const matching = (name: string) =>
    [...byName.values()].filter((listener) =>
      listener.on.some((pattern) => matchesEvent(pattern, name)),
    );

  let built = false;
  const layer = Layer.effect(Events)(
    Effect.gen(function* () {
      built = true;
      const scope = yield* Effect.scope;
      // Without the scope this layer is built in: a run that took it would keep
      // what it opens until the app stops, for every later run to find.
      let context = Context.omit(Scope.Scope)(
        yield* Effect.context<any>(),
      ) as Context.Context<any>;
      const hooks = yield* RecordingHooks;
      /** Runs a listener or a schedule with the app's services, in the scope of the platform event that drains, else in one of its own. */
      const inApp = <A, E>(
        ran: Effect.Effect<A, E, any>,
      ): Effect.Effect<A, E> =>
        Effect.flatMap(executionContext(context), (services) =>
          Effect.provideContext(
            Option.isSome(Context.getOption(services, Scope.Scope))
              ? ran
              : Effect.scoped(ran),
            services,
          ),
        );
      const deliverables = new Map<string, Deliverable>();
      // The durable runs of workflow listeners and schedules, on the app's workflow
      // engine. Registering one takes the runs that no process holds, so a process
      // that only records events (`dispatch: false`) does not, unless it drains by hand;
      // it still checks that the engine is there, so a missing one is reported at start.
      const starters = new Map<EventListener | Schedule, WorkflowStarter>();
      const registering = Semaphore.makeUnsafe(1);
      const starter = (part: EventListener | Schedule) =>
        registering.withPermits(1)(
          Effect.suspend(() => {
            const found = starters.get(part);
            if (found) return Effect.succeed(found);
            // The runs belong to the app's scope, whichever fiber registers first.
            return Effect.tap(
              Effect.provideService(
                typeof BRICK_WITHOUT_WORKFLOWS !== "undefined"
                  ? (Effect.void as never)
                  : registerWorkflow(part, () => context),
                Scope.Scope,
                scope,
              ),
              (made) => Effect.sync(() => starters.set(part, made)),
            );
          }),
        );
      for (const part of [...byName.values(), ...schedules])
        if (part.workflow)
          yield* dispatch !== false
            ? starter(part)
            : typeof BRICK_WITHOUT_WORKFLOWS !== "undefined"
              ? Effect.void
              : requireEngine(part, context);
      const pacers = new Map<string, Pacer>();
      for (const listener of byName.values()) {
        if (!listener.rateLimit) continue;
        const { max, windowMs } = listener.rateLimit;
        const owner = services.find((service) =>
          service.listListeners().includes(listener),
        );
        const storage = requireStorage(
          { storage: owner?.storage },
          `Listener '${listener.name}', which declares rateLimit,`,
        );
        // A process that delivers finds out at start. One that only records needs none,
        // unless it drains by hand: then each count fails, and nothing starts without its limit.
        if (dispatch !== false) yield* storage;
        const key = storageKey("rate-limit", [
          owner?.name ?? null,
          "listener",
          listener.name,
        ]);
        pacers.set(listener.name, {
          max,
          count: Effect.provideContext(
            Effect.flatMap(storage, (found) =>
              increment(found, key, windowMs, false),
            ),
            context,
          ),
        });
      }
      const deliverable = (name: string) => {
        const listener = byName.get(name);
        if (!listener) return undefined;
        let found = deliverables.get(name);
        if (!found) {
          const { run, errors, retry, maxAttempts, concurrency } = listener;
          const pacer = pacers.get(name);
          found = {
            ...(pacer ? { pacer } : {}),
            ...(concurrency !== undefined ? { concurrency } : {}),
            ...(listener.claimTimeout !== undefined
              ? { claimTimeoutMs: claimTimeoutMs(listener.claimTimeout) }
              : {}),
            ...(errors ? { errors } : {}),
            ...(retry ? { retry } : {}),
            ...(maxAttempts !== undefined ? { maxAttempts } : {}),
            run: (delivery) => {
              const ran = listener.workflow
                ? Effect.suspend(() => {
                    const { attempt: _attempt, ...event } = delivery;
                    return Effect.flatMap(starter(listener), (found) =>
                      found.start(event),
                    );
                  })
                : asRun(inApp(Effect.suspend(() => run(delivery))));
              // The outbox row keeps the message; the log keeps the whole cause, inside the delivery's span.
              const logged = Effect.tapCause(ran, (cause) =>
                tell(
                  `[Brick] Listener '${name}' failed (attempt ${delivery.attempt})`,
                  cause,
                  { place: "listener", name, attempt: delivery.attempt },
                ),
              );
              return ofEvent(
                delivery.id,
                typeof BRICK_WITHOUT_TELEMETRY === "undefined" &&
                  telemetry &&
                  !listener.workflow
                  ? traceListenerDelivery(delivery, logged)
                  : logged,
              );
            },
          };
          deliverables.set(name, found);
        }
        return found;
      };

      // A listener's `concurrency` and `rateLimit` count every outbox of the process.
      const slots = makeSlots();
      const recorders = new Map<
        unknown,
        {
          table: OutboxTable;
          dispatcher: Dispatcher;
          /** A dispatcher that lives as long as one platform event. */
          forEvent: (scope: Scope.Scope) => Dispatcher;
          owners: readonly EventChecker[];
          /** What runs after a commit. One value, so a transaction queues it once. */
          notify: Effect.Effect<void>;
        }
      >();
      for (const { handle, table, owners } of recording) {
        const db = yield* handle.Database;
        const shared = {
          db,
          table,
          listener: deliverable,
          names: () => byName.keys(),
          purge: { last: 0 },
          waitingIndex: unknownIndex(),
          options: dispatch || {},
          context,
        };
        const dispatcher = makeDispatcher({ ...shared, slots, scope });
        recorders.set(db, {
          table,
          owners,
          dispatcher,
          // Only what is counted is shared: a wake would run in the event that made the other dispatcher, and an event cannot wait for a count of another.
          forEvent: (scope) =>
            makeDispatcher({
              ...shared,
              slots: { ...slots, counting: new Map(), wake: new Set() },
              scope,
            }),
          // After the outermost commit, also of a transaction the app opened itself.
          notify: afterCommitOn(
            db,
            Effect.suspend(() => start).pipe(
              Effect.andThen(dispatcher.notify),
              Effect.andThen(hooks.onRecorded ?? Effect.void),
            ),
          ),
        });
      }
      const dispatchers = [...recorders.values()].map((r) => r.dispatcher);

      /**
       * The dispatchers and the scheduler for the current fiber. A platform event has its own, in its own scope:
       * on Workers a fiber resumed by another event (a shared lock, a shared set of runs) goes on in that event,
       * and its connection is refused there.
       */
      const forFiber = <A>(
        run: (
          dispatchers: readonly Dispatcher[],
          scheduler: Scheduler | undefined,
        ) => Effect.Effect<A>,
      ): Effect.Effect<A> =>
        Effect.flatMap(Execution, (execution) => {
          const event = Context.getOrUndefined(execution, Scope.Scope);
          return event
            ? run(
                [...recorders.values()].map((r) => r.forEvent(event)),
                schedulerIn?.(event),
              )
            : run(dispatchers, scheduler);
        });
      const total = (drains: readonly Effect.Effect<number>[]) =>
        Effect.map(Effect.all(drains), (ran) =>
          ran.reduce((sum, count) => sum + count, 0),
        );

      let scheduler: Scheduler | undefined;
      let schedulerIn: ((scope: Scope.Scope) => Scheduler) | undefined;
      if (scheduleSource) {
        const db = yield* scheduleSource.handle.Database;
        const shared: Omit<Parameters<typeof makeScheduler>[0], "scope"> = {
          db,
          table: scheduleSource.table,
          schedules,
          runner: (schedule, run) => {
            const ran = schedule.workflow
              ? Effect.suspend(() => {
                  const { attempt: _attempt, ...started } = run;
                  return Effect.flatMap(starter(schedule), (found) =>
                    found.start(started),
                  );
                })
              : asRun(inApp(Effect.suspend(() => schedule.run(run))));
            // The run's table row keeps the message; the log keeps the whole cause, inside the run's span.
            const logged = Effect.tapCause(ran, (cause) =>
              tell(
                `[Brick] Schedule '${schedule.name}' failed (attempt ${run.attempt})`,
                cause,
                {
                  place: "schedule",
                  name: schedule.name,
                  attempt: run.attempt,
                },
              ),
            );
            return typeof BRICK_WITHOUT_TELEMETRY === "undefined" && telemetry
              ? traceScheduleRun(run, logged)
              : logged;
          },
          options: resolveDispatchOptions(dispatch || {}),
          unsynced: new Set(scheduleNames),
          context,
        };
        schedulerIn = (scope) => makeScheduler({ ...shared, scope });
        const own = schedulerIn(scope);
        scheduler = {
          ...own,
          // As after a commit: a host that polls nothing has to be told.
          trigger: (name) =>
            Effect.tap(own.trigger(name), (set) =>
              set ? (hooks.onRecorded ?? Effect.void) : Effect.void,
            ),
        };
      }

      let started = false;
      let stopping = false;
      const stopGate = Semaphore.makeUnsafe(1);
      const handle = {
        stop: () => Effect.runPromise(hub.stop),
      };

      const start = Effect.suspend(() => {
        // A process being stopped exits when the stop is done, and would drop what
        // this start claims. A startup that finishes late, or a commit, lands here.
        if (dispatch === false || started || stopping) return Effect.void;
        started = true;
        startedHubs.add(handle);
        return Effect.all(
          [...dispatchers.map((d) => d.start), scheduler?.start ?? Effect.void],
          { discard: true },
        );
      });

      const insert = (
        recorder: { table: OutboxTable; owners: readonly EventChecker[] },
        tx: any,
        context: EventContext,
        name: string,
        payload: unknown,
        encoded = false,
      ): Effect.Effect<boolean> =>
        Effect.flatMap(
          checkEvent(
            context.service ??
              recorder.owners.find((s) => name.startsWith(`${s.name}.`)) ??
              recorder.owners.at(-1)!,
            name,
            payload,
            encoded,
          ),
          (json) => write(recorder, tx, context, name, json),
        );
      const write = (
        recorder: { table: OutboxTable },
        tx: any,
        context: EventContext,
        name: string,
        payload: unknown,
      ): Effect.Effect<boolean> => {
        const listeners = matching(name);
        if (!listeners.length) return Effect.as(noteDropped(name), false);
        return Effect.flatMap(nowDate, (occurredAt) => {
          const id = newEventId();
          const inserted = Effect.as(
            tx.insert(recorder.table as any).values(
              outboxRows(
                {
                  id,
                  name,
                  payload,
                  occurredAt,
                  ...(context.traceId ? { traceId: context.traceId } : {}),
                  ...(context.source ? { source: context.source } : {}),
                },
                listeners.map((listener) => listener.name),
              ),
            ) as Effect.Effect<unknown, unknown>,
            true,
          );
          // Before the row is there, which a delivery may claim at once.
          return Effect.andThen(noteToolEvent(id), inserted);
        }).pipe(Effect.orDie);
      };

      const hub: EventsHub = {
        wants: (name) => matching(name).length > 0,
        records: (db) => recorders.has(db),
        recorderFor: (name) =>
          recorders.size === 1
            ? recorders.keys().next().value
            : [...recorders].find(([, { owners }]) =>
                owners.some((owner) => name.startsWith(`${owner.name}.`)),
              )?.[0],
        transaction: (db, eventContext, fn) =>
          Effect.suspend(() => {
            const recorder = recorders.get(db);
            if (!recorder) return Effect.die(new Error(NO_OUTBOX));
            return runInTransaction(db, (tx) =>
              fn(tx, (name, payload, options) =>
                Effect.flatMap(
                  insert(
                    recorder,
                    tx,
                    eventContext,
                    name,
                    payload,
                    options?.encoded,
                  ),
                  (recorded) =>
                    recorded
                      ? onTransactionCommitOnce(
                          recorder.notify,
                          hooks.onRecording,
                        )
                      : Effect.void,
                ),
              ),
            );
          }),
        start,
        stop: stopGate.withPermits(1)(
          Effect.suspend(() => {
            stopping = true;
            started = false;
            return Effect.all(
              [
                ...dispatchers.map((d) => d.stop),
                scheduler?.stop ?? Effect.void,
              ],
              { discard: true },
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  stopping = false;
                  startedHubs.delete(handle);
                }),
              ),
            );
          }),
        ),
        drain: forFiber((dispatchers) =>
          total(dispatchers.map(({ drain }) => drain)),
        ),
        counts: Effect.gen(function* () {
          const total = Object.fromEntries(
            OUTBOX_STATUSES.map((status) => [status, 0]),
          ) as OutboxCounts;
          for (const dispatcher of dispatchers) {
            const counts = yield* dispatcher.counts;
            for (const status of OUTBOX_STATUSES)
              total[status] += counts[status];
          }
          return total;
        }),
        listDead: (limit = 100) =>
          Effect.gen(function* () {
            const found: DeadDelivery[] = [];
            for (const dispatcher of dispatchers)
              found.push(...(yield* dispatcher.listDead(limit)));
            // ISO timestamps sort as text.
            found.sort((a, b) => compareText(b.occurredAt, a.occurredAt));
            return found.slice(0, limit);
          }),
        retryDead: (deliveryId) =>
          Effect.gen(function* () {
            let total = 0;
            for (const dispatcher of dispatchers)
              total += yield* dispatcher.retryDead(deliveryId);
            if (total && hooks.onRecorded) yield* hooks.onRecorded;
            return total;
          }),
        scheduler,
        host: {
          drain: forFiber((dispatchers, scheduler) =>
            total([
              ...dispatchers.map(({ drain }) => drain),
              ...(scheduler ? [scheduler.drainRetries] : []),
            ]),
          ),
          fire: (name, at) =>
            forFiber((_, scheduler) =>
              scheduler
                ? scheduler.fire(name, at)
                : Effect.die(new Error(`No schedule named '${name}'`)),
            ),
          nextAt: Effect.map(
            Effect.all([
              ...dispatchers.map(({ nextAt }) => nextAt),
              ...(scheduler ? [scheduler.nextRetryAt] : []),
            ]),
            earliest,
          ),
        },
      };
      context = Context.add(context, Events, hub);
      yield* Effect.addFinalizer(() => hub.stop);
      return hub;
    }),
  ) as Layer.Layer<Events>;

  const describe = (): EventsDefinition => ({
    listeners: [...byName.values()].map((listener) => ({
      name: listener.name,
      on: [...listener.on],
      kind: listener.workflow ? ("workflow" as const) : ("handler" as const),
    })),
    dispatch: dispatch !== false,
    recorders: [...recorderNames],
    ...(schedules.length
      ? {
          schedules: schedules.map((schedule) => ({
            name: schedule.name,
            kind: schedule.workflow
              ? ("workflow" as const)
              : ("handler" as const),
            ...(schedule.cron
              ? { cron: schedule.cron.source, timeZone: schedule.timeZone }
              : { every: schedule.every }),
            enabled: schedule.enabled,
          })),
        }
      : {}),
  });

  /** `app.events`, over the runtime that `layer` was built into. Nothing is built until it is used. */
  const bind = (
    runtime: ManagedRuntime.ManagedRuntime<never, any>,
  ): AppEvents => {
    const run = <A>(effect: Effect.Effect<A, unknown, Events>) =>
      (runtime as ManagedRuntime.ManagedRuntime<Events, any>).runPromise(
        effect,
      );
    const control: ScheduleControl = {
      list: () => run(Events.use((hub) => hub.scheduler!.list)),
      trigger: (name) => run(Events.use((hub) => hub.scheduler!.trigger(name))),
      drain: () => run(Events.use((hub) => hub.scheduler!.drain)),
    };
    return {
      start: () => run(Events.use((hub) => hub.start)),
      // Nothing to stop when the layer was never built: do not open the databases for it.
      stop: async () => {
        if (built) await run(Events.use((hub) => hub.stop));
      },
      drain: () => run(Events.use((hub) => hub.drain)),
      counts: () => run(Events.use((hub) => hub.counts)),
      retryDead: (deliveryId) =>
        run(Events.use((hub) => hub.retryDead(deliveryId))),
      listDead: (limit) => run(Events.use((hub) => hub.listDead(limit))),
      schedules: schedules.length ? control : undefined,
      describe,
    };
  };

  return { layer, describe, bind };
}
