import { traceScheduleRun } from "../telemetry";
import { GLOBAL_SYMBOL } from "../client/telemetry-names";
import { settle, withRuntime, type appRuntime } from "../effect";
import { Dispatcher, type OutboxCounts } from "./dispatcher";
import { newEventId } from "./id";
import { listenerDeps, validateListener } from "./listener";
import { outboxRows, OUTBOX_STATUSES, type OutboxTable } from "./outbox";
import { runInTransaction } from "./transaction";
import type {
  DispatchOptions,
  EventDelivery,
  EventListener,
  EventRecorder,
  EventsOptions,
  EventsWorld,
  ServiceEvents,
} from "./types";
import { isWorkflowBundleShipped, WorkflowRuntime } from "./workflows";
import { runWithDeps } from "../deps";
import { portOf, type ServicePort } from "../service-port";
import { DuplicateNameError, type Service } from "../types";
import type { Schedule } from "../schedules/schedule";
import { Scheduler, type ScheduleState } from "../schedules/scheduler";
import type { ScheduleTable } from "../schedules/table";
import { outsideRedaction } from "../sensitive";

export function matchesEvent(pattern: string, name: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) return name.startsWith(pattern.slice(0, -1));
  return pattern === name;
}

/** The services of each database that records events, by name, so `emitEvent(ctx, ...)` can find one from `ctx.db`. */
const recordingServices = new WeakMap<object, Map<string, ServicePort>>();

/** The service over `db` that checks event `name`: the one whose name prefixes it, else the last. */
export function recordingService(
  db: object,
  name: string,
): ServicePort | undefined {
  const services = [...(recordingServices.get(db)?.values() ?? [])];
  return (
    services.find((service) => name.startsWith(`${service.name}.`)) ??
    services.at(-1)
  );
}

// Shared by name: the CLI that stops the hubs may hold another copy of this package.
const startedHubs = ((globalThis as Record<symbol, unknown>)[
  Symbol.for(GLOBAL_SYMBOL.eventsStarted)
] ??= new Set()) as Set<Pick<EventsHub, "stop">>;

/**
 * Stop every events hub started in this process, by any copy of `@brickkit/core`,
 * and wait for their deliveries. A hub that fails to stop does not cut the wait
 * for the others: the first failure is thrown once every hub is done.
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

/** What the dispatcher runs for a delivery. */
export interface Deliverable {
  readonly maxAttempts?: number;
  readonly errors?: EventListener["errors"];
  readonly retry?: EventListener["retry"];
  run(delivery: EventDelivery): void | Promise<void>;
}

/**
 * The events of one app: who listens, where events are recorded, and the
 * dispatchers that deliver them. `brick({ events })` makes one and puts it on
 * `app.events`.
 */
export class EventsHub {
  private readonly byName = new Map<string, EventListener>();
  private readonly dispatchers = new Map<OutboxTable, Dispatcher>();
  private readonly deliverables = new Map<string, Deliverable>();
  private readonly dispatchOptions: DispatchOptions | false;
  private readonly runtime: WorkflowRuntime | undefined;
  private readonly recorderNames: string[] = [];
  private readonly scheduleList: Schedule[] = [];
  private scheduler: Scheduler | undefined;
  private started = false;
  private stopping: Promise<void> | undefined;

  /**
   * @param options - The `events` option.
   * @param deps - The deps of the app's services, which `useDeps()` returns in
   * its listeners, schedules and workflow steps.
   * @param telemetry - Trace each schedule run, as `brick({ telemetry })` does requests.
   */
  constructor(
    options: EventsOptions,
    private readonly deps: Record<string, unknown> = {},
    private readonly telemetry = false,
    private readonly effects?: ReturnType<typeof appRuntime>,
  ) {
    for (const listener of options.listeners ?? []) {
      validateListener(listener);
      if (this.byName.has(listener.name))
        throw new DuplicateNameError(
          `Duplicate event listener '${listener.name}'`,
        );
      this.byName.set(listener.name, listener);
    }
    const scheduleNames = new Set<string>();
    for (const schedule of options.schedules ?? []) {
      if (scheduleNames.has(schedule.name))
        throw new DuplicateNameError(`Duplicate schedule '${schedule.name}'`);
      scheduleNames.add(schedule.name);
      this.scheduleList.push(schedule);
    }
    const workflowListeners = [
      ...this.byName.values(),
      ...this.scheduleList,
    ].filter((listener) => listener.workflow);
    if (workflowListeners.length) {
      if (!options.world)
        throw new Error(
          `${"on" in workflowListeners[0]! ? "Event listener" : "Schedule"} '${workflowListeners[0]!.name}' runs a workflow, so events needs a world: ` +
            "brick({ events: { world: createWorld(...) } }) with createWorld from @brickkit/redis-world.",
        );
      this.runtime = new WorkflowRuntime(
        options.world,
        options.workflows,
        workflowListeners,
        deps,
      );
    }
    this.dispatchOptions =
      options.dispatch === false
        ? false
        : options.dispatch === true || options.dispatch === undefined
          ? {}
          : options.dispatch;
  }

  /**
   * Give each service whose database holds an outbox table a recorder, and a
   * dispatcher for that table. Call it before the first request: a service has no
   * recorder until then.
   *
   * @param services - The app's services.
   * @returns The hub, for chaining.
   */
  attach(services: readonly Service<any, any>[]): this {
    for (const service of services.map(portOf)) {
      const table = service.getOutbox();
      if (!table) continue;
      this.recorderNames.push(service.name);
      service.setRecorder(
        this.bind(table, (name, payload) => service.checkEvent(name, payload)),
      );
      const db = service.getDb();
      if (db && typeof db === "object") {
        const named = recordingServices.get(db) ?? new Map();
        named.set(service.name, service);
        recordingServices.set(db, named);
      }
      if (!this.dispatchers.has(table))
        this.dispatchers.set(
          table,
          new Dispatcher(
            db,
            table,
            (name) => this.deliverable(name),
            this.dispatchOptions || {},
          ),
        );
    }
    if (this.scheduleList.length) this.attachSchedules(services);
    if (this.recorderNames.length === 0 && this.byName.size > 0) {
      console.warn(
        "[Brick-TS] events are configured, but no service database has an outbox table. " +
          "Add outboxTable() to a database's tables so its writes can record events.",
      );
    }
    return this;
  }

  matching(name: string): EventListener[] {
    const found: EventListener[] = [];
    for (const listener of this.byName.values())
      if (listener.on.some((pattern) => matchesEvent(pattern, name)))
        found.push(listener);
    return found;
  }

  describe(): EventsDefinition {
    return {
      listeners: [...this.byName.values()].map((listener) => ({
        name: listener.name,
        on: [...listener.on],
        kind: listener.workflow ? ("workflow" as const) : ("handler" as const),
      })),
      dispatch: this.dispatchOptions !== false,
      recorders: [...this.recorderNames],
      ...(this.scheduleList.length
        ? {
            schedules: this.scheduleList.map((schedule) => ({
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
    };
  }

  /** The app's schedules, when it has any. Running them follows `start()` and `stop()`. */
  get schedules(): ScheduleControl | undefined {
    const scheduler = this.scheduler;
    return (
      scheduler && {
        list: () => scheduler.list(),
        trigger: (name) => scheduler.trigger(name),
        drain: () => scheduler.drain(),
      }
    );
  }

  /**
   * Find the one schedule table among the services' databases.
   *
   * @throws When none holds one, or more than one does: a schedule must have
   * one place where its state lives.
   */
  private attachSchedules(services: readonly Service<any, any>[]): void {
    const found = new Map<ScheduleTable, unknown>();
    for (const service of services.map(portOf)) {
      const table = service.getScheduleTable();
      if (table && !found.has(table)) found.set(table, service.getDb());
    }
    if (found.size !== 1)
      throw new Error(
        found.size
          ? "Brick: schedules need exactly one scheduleTable(), but several databases hold one."
          : "Brick: schedules keep their state in a scheduleTable(), and no service database holds one. Add scheduleTable() to a database's tables.",
      );
    const [[table, db]] = [...found];
    const options = this.dispatchOptions || {};
    this.scheduler = new Scheduler(
      db,
      table,
      this.scheduleList,
      (schedule, run) => {
        const start = () =>
          schedule.workflow
            ? this.runtime!.startScheduled(schedule, run)
            : runWithDeps(this.deps, () =>
                withRuntime(this.effects, async () =>
                  settle(schedule.run!(run)),
                ),
              );
        return this.telemetry ? traceScheduleRun(run, start) : start();
      },
      {
        timer: options.timer ?? true,
        intervalMs: options.intervalMs ?? 1_000,
        claimTimeoutMs: options.claimTimeoutMs ?? 60_000,
      },
    );
  }

  /**
   * Where the workflow bundle is read from, the project it is built from, and
   * the world the workflows run on. Only set when a listener runs a workflow.
   * The CLI builds the bundle there before events start, and shows the world's
   * runs in the dev dashboard. `shipped`: a compiled server reads the bundle
   * `brick build` shipped beside it, so there is nothing to build.
   */
  get workflows():
    | { root: string; dir: string; world: EventsWorld; shipped: boolean }
    | undefined {
    return (
      this.runtime && {
        root: this.runtime.root,
        dir: this.runtime.dir,
        world: this.runtime.world,
        shipped: isWorkflowBundleShipped(),
      }
    );
  }

  /**
   * Resume the workflow that waits on a webhook. The server mounts this on the
   * route the Workflow SDK puts in webhook URLs.
   */
  webhook(request: Request): Promise<Response> {
    if (!this.runtime)
      throw new Error("No listener of this app runs a workflow");
    return this.runtime.handleWebhook(request);
  }

  /**
   * Start delivering recorded events from this process, and start the world that
   * runs workflow listeners. Does nothing if this process only records events
   * (`dispatch: false`), already started, or a stop is still waiting.
   */
  start(): void {
    // A process being stopped exits when the stop is done, and would drop what
    // this start claims. A startup that finishes late, or a commit, lands here.
    if (this.dispatchOptions === false || this.started || this.stopping) return;
    this.started = true;
    startedHubs.add(this);
    this.runtime?.warmUp();
    for (const dispatcher of this.dispatchers.values()) dispatcher.start();
    this.scheduler?.start();
  }

  /**
   * Stop delivering, wait for the deliveries that are running, and close the
   * world. A world cannot be started again, so workflow listeners stop for good.
   * A stop that arrives while another runs waits for that one.
   */
  stop(): Promise<void> {
    return (this.stopping ??= this.shutDown().finally(() => {
      // Removed only when done, so a stop-all waits for a stop already running.
      this.stopping = undefined;
      startedHubs.delete(this);
    }));
  }

  private async shutDown(): Promise<void> {
    this.started = false;
    await Promise.all([
      ...[...this.dispatchers.values()].map((dispatcher) => dispatcher.stop()),
      this.scheduler?.stop(),
    ]);
    await this.runtime?.close();
  }

  /**
   * Deliver everything that is due now and wait for it. For tests and for
   * workers that drive delivery themselves.
   *
   * @returns How many deliveries ran.
   */
  async drain(): Promise<number> {
    let total = 0;
    for (const dispatcher of this.dispatchers.values())
      total += await dispatcher.drain();
    return total;
  }

  /** How many rows are in each state, across the app's outbox tables. */
  async counts(): Promise<OutboxCounts> {
    const total = Object.fromEntries(
      OUTBOX_STATUSES.map((status) => [status, 0]),
    ) as OutboxCounts;
    for (const dispatcher of this.dispatchers.values()) {
      const counts = await dispatcher.counts();
      for (const status of OUTBOX_STATUSES) total[status] += counts[status];
    }
    return total;
  }

  /**
   * Put parked deliveries back in line.
   *
   * @param deliveryId - One delivery. Omit it to retry every dead one.
   * @returns How many deliveries were put back.
   */
  async retryDead(deliveryId?: string): Promise<number> {
    let total = 0;
    for (const dispatcher of this.dispatchers.values())
      total += await dispatcher.retryDead(deliveryId);
    return total;
  }

  private deliverable(name: string): Deliverable | undefined {
    const listener = this.byName.get(name);
    if (!listener) return undefined;
    let found = this.deliverables.get(name);
    if (!found) {
      const { run, workflow, maxAttempts, errors, retry } = listener;
      const deps = listenerDeps(listener) ?? this.deps;
      found = {
        ...(errors ? { errors } : {}),
        ...(retry ? { retry } : {}),
        ...(maxAttempts !== undefined ? { maxAttempts } : {}),
        run: workflow
          ? (delivery) => this.runtime!.startRun(listener, delivery)
          : (delivery) =>
              runWithDeps(deps, () =>
                withRuntime(this.effects, () => settle(run!(delivery))),
              ),
      };
      this.deliverables.set(name, found);
    }
    return found;
  }

  private bind(
    table: OutboxTable,
    check: (name: string, payload: unknown) => void,
  ): ServiceEvents {
    const startAndNotify = () =>
      outsideRedaction(() => {
        this.start();
        this.dispatchers.get(table)?.notify();
      });
    const insert = async (
      tx: any,
      context: { traceId?: string; source?: string },
      name: string,
      payload: unknown,
    ): Promise<boolean> => {
      check(name, payload);
      const listeners = this.matching(name);
      if (!listeners.length) return false;
      await tx.insert(table as any).values(
        outboxRows(
          {
            id: newEventId(),
            name,
            payload,
            occurredAt: new Date(),
            ...context,
          },
          listeners.map((listener) => listener.name),
        ),
      );
      return true;
    };
    return {
      wants: (name) => this.matching(name).length > 0,
      transaction: async (db, context, fn) => {
        let recorded = false;
        const result = await runInTransaction(db, async (tx) => {
          const record: EventRecorder = async (name, payload) => {
            if (await insert(tx, context, name, payload)) recorded = true;
          };
          return fn(tx, record);
        });
        if (recorded) startAndNotify();
        return result;
      },
      record: async (tx, context, name, payload) => {
        await insert(tx, context, name, payload);
      },
    };
  }
}
