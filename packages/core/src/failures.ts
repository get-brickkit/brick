import { AsyncLocalStorage } from "node:async_hooks";
import {
  Cause,
  Clock,
  Context,
  Effect,
  ErrorReporter,
  Fiber,
  Layer,
  Logger,
  LogLevel,
  References,
} from "effect";
import { defaultLogger } from "./context";
import { codeOf, failureOfCause, untold, type FailureContext } from "./errors";
import { brickLogger } from "./logger";
import {
  redactingLoggers,
  redactingReporters,
  Redactions,
  redactValues,
} from "./sensitive";
import { isStored } from "./told";
import { logLine } from "./telemetry";
import { prettyCause, shownCause, shownError } from "./validation-issues";

/** Where in the app a failure happened. It holds names and ids, and nothing that a caller sent. */
export interface FailurePlace {
  readonly place:
    | "action"
    | "webhook"
    | "endpoint"
    | "plugin"
    | "hook"
    | "listener"
    | "schedule"
    | "workflow"
    | "background"
    | "socket";
  /** The service that owns it. */
  readonly service?: string | undefined;
  /** Its name in the service. For an endpoint, the method and the path it was declared with. */
  readonly name?: string | undefined;
  /** The `x-request-id` and `x-trace-id` of the request. A caller may send its own. */
  readonly requestId?: string | undefined;
  readonly traceId?: string | undefined;
  /** Which try of a listener or a schedule it was, from 1. */
  readonly attempt?: number | undefined;
}

/** What a tool of `reportFailures` receives. */
export interface ReportedFailure {
  /** What was thrown, or what an Effect failed with. The value that a schema refused is left out of it. */
  readonly error: Error;
  /** The whole `Cause`, with the same left out. */
  readonly cause: Cause.Cause<unknown>;
  /** `undefined` for a failure that Effect itself reports, such as one of a host's own routes. */
  readonly where: FailurePlace | undefined;
}

/** The place of the failure that is reported now, for a reporter made with Effect's own `ErrorReporter`: `fiber.getRef(CurrentFailurePlace)`. */
export const CurrentFailurePlace = Context.Reference<FailurePlace | undefined>(
  "@brickkit/core/FailurePlace",
  { defaultValue: () => undefined },
);

/** One telling of a failure: how many tools are still at it, and when the last of them started or ended. */
interface Telling {
  busy: number;
  at: number;
}
// Both of these are one for all copies of this package: a workflow is told of by the copy that `@brickkit/workflows` has.
const TELLING = Symbol.for("brickkit.core.telling");
const telling: AsyncLocalStorage<Telling> =
  (globalThis as any)[TELLING] ?? new AsyncLocalStorage<Telling>();
(globalThis as any)[TELLING] = telling;
const asTelling = (tell: () => void) =>
  telling.run({ busy: 0, at: Date.now() }, tell);

/**
 * Whether a tool recorded the event whose delivery runs. It counts for more
 * than `telling`: the turn that a tool wakes delivers the events of others too,
 * and the later tries of its own come from the poller.
 */
const FromTool = Context.Reference<boolean | undefined>(
  "@brickkit/core/FromTool",
  { defaultValue: () => undefined },
);

/**
 * Whether what runs now was started by a tool, such as an action that stores a
 * report. Telling the tools of its failure would start it again, for ever.
 * Only while the tool works, and a little longer for one that does not return
 * its work: a database connection that a tool opens keeps this context for its
 * whole life, with the failures of later requests on it.
 */
const fromTool = (services: Services | undefined): boolean => {
  const delivered = services && Context.get(services, FromTool);
  if (delivered !== undefined) return delivered;
  const now = telling.getStore();
  // A tool that never ends its work counts for ten minutes.
  return (
    now !== undefined && Date.now() - now.at < (now.busy > 0 ? 600_000 : 5_000)
  );
};

/** The events that a tool recorded in this process. The oldest leaves first, so it cannot fill the memory. */
const TOOL_EVENTS_KEY = Symbol.for("brickkit.core.tool-events");
const toolEvents: Set<string> =
  (globalThis as any)[TOOL_EVENTS_KEY] ?? new Set<string>();
(globalThis as any)[TOOL_EVENTS_KEY] = toolEvents;
const TOOL_EVENTS = 10_000;

/** Remembers the event `id`, when a tool records it. */
export const noteToolEvent = (id: string): Effect.Effect<void> =>
  Effect.withFiber((fiber) => {
    if (fromTool(fiber.context as Services)) {
      toolEvents.add(id);
      if (toolEvents.size > TOOL_EVENTS)
        toolEvents.delete(toolEvents.values().next().value!);
    }
    return Effect.void;
  });

/** `delivery` of the event `id`. When a tool recorded it, no tool is told of what fails in it. */
export const ofEvent = <A, E, R>(
  id: string,
  delivery: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() =>
    Effect.provideService(delivery, FromTool, toolEvents.has(id)),
  );

/**
 * Says when the app has stopped. Its loggers have flushed by then, so a line
 * that comes later is printed.
 */
export const AppEnd = Context.Reference<{ over: boolean } | undefined>(
  "@brickkit/core/AppEnd",
  { defaultValue: () => undefined },
);

/** `shownError` for what a tool threw, which may throw again when it is read. */
const shownThrow = (error: unknown): unknown => {
  try {
    return shownError(error);
  } catch {
    return "It threw an error that cannot be read";
  }
};

/** Runs what an app plugged in, and gives `refused` what it throws or fails with, now or later. */
const settle = (run: () => unknown, refused: (error: unknown) => void) => {
  const now = telling.getStore();
  const ended = () => {
    if (!now) return;
    now.busy--;
    now.at = Date.now();
  };
  try {
    const result = run();
    if (Effect.isEffect(result)) {
      if (now) now.busy++;
      return void Effect.runFork(
        Effect.tapCause(result as Effect.Effect<unknown, unknown>, (cause) =>
          Effect.sync(() => refused(Cause.squash(cause))),
        ),
      ).addObserver(ended);
    }
    // Not awaited: a tool that never answers must not hold up the answer or the loop.
    if (
      typeof (result as PromiseLike<unknown> | undefined)?.then === "function"
    ) {
      if (now) now.busy++;
      (result as PromiseLike<unknown>).then(ended, (error) => {
        ended();
        refused(error);
      });
    }
  } catch (error) {
    refused(error);
  }
};

/** Runs a tool of the user. What it throws is printed, and stops nothing. */
const contained = (what: string, run: () => unknown): void =>
  settle(run, (error) =>
    defaultLogger.error(`[Brick] ${what} failed`, shownThrow(error)),
  );

const asError = (thrown: unknown): Error =>
  thrown instanceof Error ? thrown : Cause.prettyErrors(Cause.die(thrown))[0]!;

/**
 * Sends every unexpected failure of the app to your own tools, such as Sentry,
 * PostHog or a table: put it in `Brick.App({ layer })`.
 *
 * A failure is unexpected when it answers a 5xx, and always in a listener, a
 * schedule, a `background()` loop and a socket, where no caller is told. A
 * workflow of your own counts when it ends with a defect, and not with an error
 * that it declares. A 404, an input that a schema refuses and a client that
 * left are not reported. Each failure is reported once, and is still logged.
 *
 * An error marked with Effect's `[ErrorReporter.ignore]` is logged and not reported.
 *
 * No request, header, body or value of a `Sensitive` field is handed over. The
 * message of an error is, so do not write a secret in one.
 *
 * A tool may return a Promise or an Effect that needs no services. One that
 * throws or fails is logged and changes nothing. Its end is not awaited: flush the tool in a finalizer of your `layer`.
 * Name all tools in one call, as a second layer of them replaces the first.
 *
 * @example
 * const Reports = Brick.reportFailures(({ error, where }) =>
 *   Sentry.captureException(error, { tags: { ...where } }),
 * );
 * export default Brick.App({ services: [orders], layer: Reports });
 */
export const reportFailures = (
  ...tools: readonly ((failure: ReportedFailure) => unknown)[]
): Layer.Layer<never> =>
  ErrorReporter.layer(
    tools.map(
      // Not `ErrorReporter.make`, which reports an error object once: one that a module keeps and throws again is a new failure.
      (tool): ErrorReporter.ErrorReporter => ({
        [ErrorReporter.TypeId]: ErrorReporter.TypeId,
        report({ cause, fiber }) {
          const where = fiber.getRef(CurrentFailurePlace);
          const shown = shownCause(cause);
          for (const reason of shown.reasons) {
            if (Cause.isInterruptReason(reason)) continue;
            const error = asError(
              Cause.isFailReason(reason) ? reason.error : reason.defect,
            );
            // As Effect's own reporters do.
            if ((error as ErrorReporter.Reportable)[ErrorReporter.ignore])
              continue;
            contained("A tool of reportFailures", () =>
              tool({ error, cause: shown, where }),
            );
          }
        },
      }),
    ),
  );

type Services = Context.Context<never>;

/** The logger or reporter that a wrapper passes on to. A property and no WeakMap: a call with `Sensitive` fields makes such wrappers each time. */
const WRAPPED = Symbol("@brickkit/core/wrapped");
interface Wrapper {
  [WRAPPED]?: object;
}

/** Says that `wrapper` passes on to `tool`, as those of a call with `Sensitive` fields do. */
export const wraps = <T extends object>(wrapper: T, tool: T): T => {
  (wrapper as Wrapper)[WRAPPED] = tool;
  return wrapper;
};

/** Whether `tools` are some of `known`, themselves or in a wrapper. */
const within = (
  tools: ReadonlySet<object>,
  known: ReadonlySet<object>,
): boolean => {
  for (const each of tools) {
    let tool = each;
    for (let next; (next = (tool as Wrapper)[WRAPPED]);) tool = next;
    if (!known.has(tool)) return false;
  }
  return true;
};

const loggersOf = (services: Services) =>
  Context.getOrUndefined(services, Logger.CurrentLoggers);

/** What the app's own `layer` is built with, for the failures of what runs in it, such as a `background()`. */
interface LayerTools {
  /** The finished app, whose loggers and reporters the layer may have brought. */
  readonly app: () => Services | undefined;
  /** Those that were there before the layer. */
  readonly loggers: ReadonlySet<object>;
  readonly reporters: ReadonlySet<object>;
  /** The log level that a host set, which the layer may change. */
  readonly level: LogLevel.LogLevel | undefined;
  /** Runs `then` once there is an app. */
  readonly whenBuilt: (then: () => void) => void;
}
const LayerTools = Context.Reference<LayerTools | undefined>(
  "@brickkit/core/LayerTools",
  { defaultValue: () => undefined },
);

/**
 * `services` with the loggers and reporters that a failure goes to. In the app's
 * own `layer` those are the ones of the finished app, unless a part of the layer
 * has its own. The lines of the app stay with the loggers of their fiber: one
 * that logs its own trouble would hear itself for ever.
 */
const forFailures = (services: Services): Services => {
  const tools = Context.get(services, LayerTools);
  const app = tools?.app();
  if (!tools || !app) return services;
  const set = Context.get(services, Redactions);
  const own = loggersOf(services);
  const given = loggersOf(app);
  const reporters = Context.get(app, ErrorReporter.CurrentErrorReporters);
  let found = services;
  if (given && (!own || within(own, tools.loggers)))
    found = Context.add(
      found,
      Logger.CurrentLoggers,
      set ? redactingLoggers(given, set) : given,
    );
  const level = Context.getOrUndefined(services, References.MinimumLogLevel);
  // Unless a part of the layer has a level of its own.
  if (level === undefined || level === tools.level)
    found = Context.add(
      found,
      References.MinimumLogLevel,
      Context.get(app, References.MinimumLogLevel),
    );
  if (
    within(
      Context.get(services, ErrorReporter.CurrentErrorReporters),
      tools.reporters,
    )
  )
    found = Context.add(
      found,
      ErrorReporter.CurrentErrorReporters,
      set ? redactingReporters(reporters, set) : reporters,
    );
  return found;
};

const asText = (arg: unknown) => (Cause.isCause(arg) ? prettyCause(arg) : arg);

/** Logs a line with the loggers of `services`. A logger that throws leaves it on the console. */
const logWith = (
  given: Services | undefined,
  level: "error" | "warn",
  args: readonly unknown[],
): void => {
  const services = given && forFailures(given);
  const set = services && Context.get(services, Redactions);
  const shown = () =>
    args.map((arg) => (set ? redactValues(set, asText(arg)) : asText(arg)));
  const print = () => defaultLogger[level](...shown());
  const loggers = services && loggersOf(services);
  if (!loggers || fromTool(services) || Context.get(services, AppEnd)?.over)
    return print();
  const log = level === "error" ? Effect.logError : Effect.logWarning;
  let printed = false;
  const refused = (error: unknown) => {
    // Once, however many of them refuse.
    if (!printed) print();
    printed = true;
    defaultLogger.error("[Brick] A logger failed", shownThrow(error));
  };
  const guarded = Context.add(
    // A logger may start work with the context of its fiber: that is a tool's, whatever is delivered.
    Context.add(services, FromTool, undefined),
    Logger.CurrentLoggers,
    new Set(
      [...loggers].map((logger) =>
        Logger.make<unknown, void>((options) =>
          settle(() => logger.log(options), refused),
        ),
      ),
    ),
  );
  // On the span too, as every line of Brick: the app's own loggers do not know the dashboard.
  logLine(level, shown(), () =>
    asTelling(() => Effect.runSyncWith(guarded)(log(...args))),
  );
};

/** `logWith`, whose line looks as it always did without an app or with its default logger. */
const printWith: typeof logWith = (services, level, args) => {
  const loggers = services && loggersOf(forFailures(services));
  if (
    !fromTool(services) &&
    (!loggers || (loggers.size === 1 && loggers.has(brickLogger)))
  )
    defaultLogger[level](...args.map(asText));
  else logWith(services, level, args);
};

/** Runs `run`, which prepares a report. What it throws must not change the answer. */
export const reporting = (run: () => void): void => {
  try {
    run();
  } catch (error) {
    defaultLogger.error(
      "[Brick] A failure could not be reported",
      shownThrow(error),
    );
  }
};

/** Hands `cause` to the reporters of `services`, in a fiber that knows the place and nothing of the request. */
const reportWith = (
  services: Services | undefined,
  cause: Cause.Cause<unknown>,
  where: FailurePlace,
): void =>
  reporting(() => {
    if (fromTool(services)) return;
    const tools = services && Context.get(services, LayerTools);
    if (tools && !tools.app())
      return tools.whenBuilt(() => reportWith(services, cause, where));
    const reporters =
      services &&
      Context.get(forFailures(services), ErrorReporter.CurrentErrorReporters);
    if (!reporters?.size) return;
    const shown = shownCause(cause);
    const known = Context.make(CurrentFailurePlace, where).pipe(
      Context.add(Clock.Clock, Context.get(services!, Clock.Clock)),
      Context.add(ErrorReporter.CurrentErrorReporters, reporters),
    );
    asTelling(() =>
      Effect.runSyncWith(known)(
        Effect.withFiber((fiber) => {
          const timestamp = fiber.getRef(Clock.Clock).currentTimeNanosUnsafe();
          for (const reporter of reporters)
            contained("An ErrorReporter", () =>
              reporter.report({ cause: shown, fiber, timestamp }),
            );
          return Effect.void;
        }),
      ),
    );
  });

/** Where `toFailure` and what is built on it tell of a failure. */
export type FailureLog = Required<FailureContext["logger"]>;

/**
 * The logger and the reporters of the app, for a failure at `where`: those of
 * the fiber that runs, or of `services` when the caller is in none of the app's.
 */
export const failureLog = (
  where: FailurePlace,
  services: () => Services | undefined = () =>
    Fiber.getCurrent()?.context as Services | undefined,
): FailureLog => ({
  error: (...args) => printWith(services(), "error", args),
  report: (cause) => reportWith(services(), cause, where),
});

/** A line of Brick's own, for the loggers of the running fiber. */
export const logLineOf = (
  level: "error" | "warn",
  ...args: readonly unknown[]
): Effect.Effect<void> =>
  Effect.withFiber((fiber) => {
    if (
      !LogLevel.isLessThan(
        level === "error" ? "Error" : "Warn",
        Context.get(
          forFailures(fiber.context as Services),
          References.MinimumLogLevel,
        ),
      )
    )
      // The ids of a call, which a line of an event or a schedule has none of.
      (Object.keys(fiber.getRef(References.CurrentLogAnnotations)).length
        ? logWith
        : printWith)(fiber.context as Services, level, args);
    return Effect.void;
  });

/** Tells of a failure that no caller is answered with: one line and one report. An interrupt is none. */
export const tell = (
  message: string,
  cause: Cause.Cause<unknown>,
  where: FailurePlace,
): Effect.Effect<void> =>
  Effect.withFiber((fiber) => {
    tellWith(fiber.context as Services, message, cause, where);
    return Effect.void;
  });

/** An interrupt that comes from inside a callback ends it like a failure, so it is told of as one. */
export const interruptAsFailure = (
  cause: Cause.Cause<unknown>,
): Cause.Cause<unknown> =>
  Cause.hasInterruptsOnly(cause)
    ? Cause.die(new Error("It was interrupted"))
    : cause;

/** `tell`, for the code of the sockets, which runs outside a fiber. */
export type TellFailure = (
  message: string,
  cause: Cause.Cause<unknown>,
  where: FailurePlace,
) => void;

export const tellWith = (
  services: Services | undefined,
  message: string,
  cause: Cause.Cause<unknown>,
  where: FailurePlace,
): void => {
  if (Cause.hasInterruptsOnly(cause)) return;
  const fresh = untold(cause);
  // It came out of an action that this code ran, which told of it already.
  if (!fresh.length) {
    if (isStored(cause)) return logWith(services, "error", [message, cause]);
    const known = failureOfCause(cause);
    return logWith(services, "error", [
      `${message}${known ? `: ${codeOf(known)}` : ""}. Its cause is logged where it failed`,
    ]);
  }
  const news = shownCause(Cause.fromReasons(fresh));
  logWith(services, "error", [message, news]);
  reportWith(services, news, where);
};

/** What a `background()` and others in the app's own `layer` need to tell the finished app's tools of a failure. */
export const toolsOfLayer = (host: Services | undefined) => {
  let app: Services | undefined;
  let waiting: (() => void)[] = [];
  return {
    layer: Layer.succeed(LayerTools)({
      app: () => app,
      loggers: host
        ? Context.get(host, Logger.CurrentLoggers)
        : new Set([brickLogger]),
      reporters: host
        ? Context.get(host, ErrorReporter.CurrentErrorReporters)
        : new Set(),
      level: host && Context.getOrUndefined(host, References.MinimumLogLevel),
      whenBuilt: (then) => void waiting.push(then),
    }),
    built: (context: Services) => {
      app = context;
      const ready = waiting;
      waiting = [];
      for (const then of ready) then();
    },
  };
};
