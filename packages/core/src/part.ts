// The seam between an app and what a package of its own adds to it.
import type { Context, Effect, Layer, Scope, Tracer } from "effect";
import type { AnyConfig } from "./config";
import type { AnyDatabaseHandle } from "./db";
import type { resolveDispatchOptions } from "./events/dispatcher";
import type { EventsDefinition } from "./events/hub";
import type { DurableWork } from "./durable";
import type { CallContext } from "./context";
import type { AnyMiddleware } from "./middleware";
import type { AppSockets } from "./socket-host";
import type { FailurePlace } from "./failures";
import type { DeclaredSchedule, Scheduler } from "./schedule-control";
import type { AppNeeds } from "./server";

/**
 * The mark of a part that an app lists in `use`: `part[APP_PART]` is `true`.
 */
export const APP_PART: unique symbol = Symbol.for(
  "brickkit.core.app-part",
) as never;

/**
 * What a package adds to an app, such as schedules or files. An app lists the
 * ones it adds by itself in `use`, as `telemetry()` returns one.
 *
 * Its fields are for Brick's own packages: they can change in any release.
 */
export interface AppPart {
  /** Set on a part that an app lists in `use`. */
  readonly [APP_PART]?: true;
  /**
   * Turns the recorder of spans on, and makes, in the app's scope, the tracer
   * that gets each span when it ends. At most one part of an app has it.
   */
  readonly spans?: Effect.Effect<Tracer.Tracer, never, Scope.Scope>;
  /**
   * The part's work beside requests, which gives the app events. Checks what the
   * app declared, once, when the app is made. Throws what is wrong.
   */
  readonly bind?: (app: {
    readonly databases: readonly AnyDatabaseHandle[];
  }) => BoundPart;
  /** The schedules it runs, which a host reads in `needsOf(app)`. */
  readonly schedules?: readonly DeclaredSchedule[];
  /** Routes the app serves for it. Claimed as Brick's own, so that no route of the app shadows one. */
  readonly routes?: readonly PartRoute[];
  /** What it provides to the app, such as the drivers that it was made with. */
  readonly layer?: Layer.Layer<never>;
  /** Every `Config` it reads, for the check at start. */
  readonly configs?: readonly AnyConfig[];
  /** What a host reads in `needsOf(app)`. */
  readonly needs?: Partial<Pick<AppNeeds, "files" | "localFiles">>;
  /** The sockets it declared, typed and raw ones. */
  readonly sockets?: AppSockets;
}

/** A route of a part. `handle` runs with the app's services and its clock. */
export interface PartRoute {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: `/${string}`;
  readonly handle: (request: Request) => Effect.Effect<Response>;
}

/**
 * The mark of a value that brings a part to the app when a service lists it in
 * `uses`: `value[USED_PART]` is a `UsedPart`.
 */
export const USED_PART: unique symbol = Symbol.for(
  "brickkit.core.used-part",
) as never;

/**
 * A kind of value that a service lists in `uses`, and that brings a part.
 * Kinds with one `name` are one kind, so two copies of a package still make one
 * part of the app.
 */
export interface UsedPart<T = any> {
  readonly name: string;
  /** The part of one app, of every value of the kind that its services list: at least one, each once. */
  part(used: readonly T[]): AppPart;
}

/** A declaration, with the name of the service that has it. */
export type Declared<T> = T & { readonly service: string };

/** What a declaration on a service needs: a name that is unique in the service, and what runs, if it runs beside requests. */
export interface Declarable {
  readonly name: string;
  readonly run?: (given: any) => Effect.Effect<void, unknown, any>;
}

/**
 * What a socket needs of the service that has it.
 *
 * For Brick's own packages: it can change in any release.
 */
export interface SocketHost {
  readonly name: string;
  readonly middleware: readonly AnyMiddleware[];
  readonly resolveContext: (
    call?: CallContext,
  ) => Effect.Effect<unknown, unknown, any>;
  /** `resolveContext` with what the service's middleware provides to `request`. */
  readonly resolveRequest: (
    call: CallContext & { request: Request },
  ) => Effect.Effect<unknown, unknown, any>;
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
   * services, or as a durable workflow for `durable(run)`. A failure is logged.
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
  /** Puts the run in a span, when the app records spans. */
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
