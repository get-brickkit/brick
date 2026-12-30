// The seam between the events of an app and work that a package of its own adds beside requests.
import type { Context, Effect, Scope } from "effect";
import type { AnyDatabaseHandle } from "./db";
import type { resolveDispatchOptions } from "./events/dispatcher";
import type { EventsDefinition } from "./events/hub";
import type { DurableWork } from "./events/workflow";
import type { FailurePlace } from "./failures";
import type { DeclaredSchedule, Scheduler } from "./schedule-control";

/**
 * Work beside requests that a package adds to an app, such as schedules.
 *
 * For Brick's own packages: it can change in any release.
 */
export interface AppPart {
  /** Checks what the app declared, once, when the app is made. Throws what is wrong. */
  readonly bind: (app: {
    readonly databases: readonly AnyDatabaseHandle[];
  }) => BoundPart;
  /** The schedules it runs, which a host reads in `needsOf(app)`. */
  readonly schedules?: readonly DeclaredSchedule[];
}

/** A declaration, with the name of the service that has it. */
export type Declared<T> = T & { readonly service: string };

/** What a declaration on a service needs: a name that is unique in the service, and what runs. */
export interface Declarable {
  readonly name: string;
  readonly run: (given: any) => Effect.Effect<void, unknown, any>;
}

/**
 * A kind of definition that a package adds to services. Kinds with one `name`
 * are one kind, so two copies of a package still make one part of the app.
 *
 * For Brick's own packages: it can change in any release.
 */
export interface PartKind<T extends Declarable = Declarable> {
  /** Also what an error calls one of them. */
  readonly name: string;
  /** `import.meta.url` of the module that declares them, so errors name the app's file and not the package's. */
  readonly url: string;
  /** The part of one app that runs what its services declared: at least one. */
  part(declared: readonly Declared<T>[]): AppPart;
}

/**
 * A part of one app, after its checks.
 *
 * For Brick's own packages: it can change in any release.
 */
export interface BoundPart {
  /** What runs as a durable workflow, registered before anything else is built. */
  readonly durable: readonly DurableWork[];
  /** What it adds to the events of `app.definition`. */
  readonly definition: Pick<EventsDefinition, "schedules">;
  /** Runs once when the app's layer is built, which holds the databases. */
  readonly make: (
    context: AppPartContext,
  ) => Effect.Effect<PartRunners, never, any>;
}

/**
 * What a part gets from the app when its layer is built.
 *
 * For Brick's own packages: it can change in any release.
 */
export interface AppPartContext {
  /** The app's scope. */
  readonly scope: Scope.Scope;
  /** The `events.dispatch` settings, with the defaults. */
  readonly options: ReturnType<typeof resolveDispatchOptions>;
  /** The app's services, which the part's timers fork on. */
  readonly services: Context.Context<never>;
  /**
   * Runs a piece of the user's code in the app, as a listener runs: with the app's
   * services, or as a durable workflow for `workflow: true`. A failure is logged.
   */
  readonly run: (work: PartWork) => Effect.Effect<void, unknown>;
  /** What a host is told after a part recorded work that waits. */
  readonly recorded: Effect.Effect<void>;
}

/** One run of the user's code. */
export interface PartWork {
  readonly declared: DurableWork;
  /** `declared.run(input)`, for a run that is not durable. */
  readonly handle: Effect.Effect<void, unknown, any>;
  /** What `declared.run` gets. A durable run starts with it, without `attempt`. */
  readonly input: { readonly attempt: number };
  /** The log line of a failure. */
  readonly failed: string;
  /** Where a failure is reported from. */
  readonly where: FailurePlace;
  /** Puts the run in a span, when the app has telemetry. */
  readonly span?: (
    run: Effect.Effect<void, unknown>,
  ) => Effect.Effect<void, unknown>;
}

/**
 * The two ways a part runs.
 *
 * For Brick's own packages: it can change in any release.
 */
export interface PartRunners {
  /** The runner of the process, which `start` and `stop` drive. */
  readonly own: PartRunner;
  /** One for a platform event, in the scope of that event. */
  readonly forEvent: (scope: Scope.Scope) => PartRunner;
  /** The scheduler's alone: what `hub.scheduler` and `app.events.schedules` drive. */
  readonly scheduler?: Scheduler;
}

/**
 * Runs what a part has to do.
 *
 * For Brick's own packages: it can change in any release.
 */
export interface PartRunner {
  readonly start: Effect.Effect<void>;
  readonly stop: Effect.Effect<void>;
  /** Runs what waits: retries, and work whose process died. Never what a host's own cron starts. */
  readonly drain: Effect.Effect<number>;
  /** When `drain` next has something to run. */
  readonly nextAt: Effect.Effect<Date | undefined>;
  /** What a host's cron starts by name. `undefined` when it is not this part's. */
  readonly fire?: (
    name: string,
    at: Date,
  ) => Effect.Effect<boolean> | undefined;
}
