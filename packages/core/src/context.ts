import { Context, Effect, References } from "effect";
import { DashboardIdentity, dashboardIdentity } from "./dashboard-identity";
import { logLine } from "./telemetry";

/** What Brick's own code logs through, where it has no Effect to log in. Apps log with `Effect.log`. */
export interface Logger {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
  debug: (...args: any[]) => void;
}

const PRINT: Record<keyof Logger, (...args: any[]) => void> = {
  info: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
  debug: (...args) => console.debug(...args),
};

/**
 * Print `[LEVEL] ...args` to the console. While a dashboard collects logs, a
 * line logged in a traced call also becomes an event on its span, as
 * `recorded` (default: `args`).
 */
export const printLog = (
  name: keyof Logger,
  args: unknown[],
  recorded: unknown[] = args,
): void =>
  logLine(name, recorded, () =>
    PRINT[name](`[${name.toUpperCase()}]`, ...args),
  );

/** A logger that prints each line with `printLog`. */
export function createLogger(): Logger {
  return {
    info: (...args) => printLog("info", args),
    warn: (...args) => printLog("warn", args),
    error: (...args) => printLog("error", args),
    debug: (...args) => printLog("debug", args),
  };
}

/** The fields every action's `ctx` has. */
export interface BaseContext {
  request: Request;
  traceId: string;
  requestId: string;
  /** The name of the service that called this one through `useService(service, { from })`. With `from`, a `caller` in the call's own context is ignored. In-process code that calls `action.run(input, { caller })` or `useService` without `from` sets it freely: an HTTP request never does, so trust it only for calls from your own code. */
  caller?: string;
  /** Set when the request came through the dashboard's `/app/*` proxy, signed by the dashboard. Read it with `yield* DashboardIdentity`. */
  dashboard?: DashboardIdentity;
}

/** What a caller of `action.run` may carry into the call's `ctx`. */
export type CallContext = Partial<BaseContext>;

const DEFAULT_REQUEST = new Request("http://localhost");
/** The logger of Brick's own code, which `brickLogger` writes through. */
export const defaultLogger = createLogger();
const newId = (kind: "tr" | "req") => `${kind}_${crypto.randomUUID()}`;

/**
 * The caller's `x-trace-id` and `x-request-id` headers, else fresh ids (the
 * trace id of the request's span, when it has one). Both are echoed on the response.
 */
export function requestIds(
  headers: Headers,
  spanTraceId?: string,
): {
  traceId: string;
  requestId: string;
} {
  return {
    traceId: headers.get("x-trace-id") || spanTraceId || newId("tr"),
    requestId: headers.get("x-request-id") || newId("req"),
  };
}

/** The framework fields of a context: what the caller gave, the rest defaulted. */
export function baseContext(fields: CallContext = {}): BaseContext {
  const request = fields.request ?? DEFAULT_REQUEST;
  const dashboard = fields.dashboard ?? dashboardIdentity(request);
  return {
    request,
    traceId: fields.traceId ?? newId("tr"),
    requestId: fields.requestId ?? newId("req"),
    ...(fields.caller !== undefined && { caller: fields.caller }),
    ...(dashboard && { dashboard }),
  };
}

/** What a running call carries for code that has no `ctx`: `emitEvent` takes the database and trace id from it, and log lines the two ids. */
export interface CurrentCallValue {
  readonly db?: unknown;
  readonly traceId: string;
  readonly requestId: string;
}

/** The call whose callback is running. `undefined` in a listener or a schedule. */
export const CurrentCall = Context.Reference<CurrentCallValue | undefined>(
  "@brickkit/core/CurrentCall",
  { defaultValue: () => undefined },
);

const provisions = new WeakMap<object, Context.Context<never>>();

/** What a call's middleware provided, kept for the callbacks that run later with its `ctx` (a socket's), so each runs with it. */
export const provisionCall = (
  ctx: object,
  provided: Context.Context<never>,
): void => void provisions.set(ctx, provided);

/**
 * Runs `effect` as part of the call `ctx` belongs to: `emitEvent` uses its
 * database and trace id, and every `Effect.log` line carries its `requestId`
 * and `traceId`. Anything without both ids is not a call's `ctx` and changes
 * nothing.
 */
export const inCall = <A, E, R>(
  ctx: unknown,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const { db, traceId, requestId, dashboard } = (ctx ??
    {}) as Partial<CurrentCallValue> & Partial<BaseContext>;
  const provided = provisions.get(ctx as object);
  const inside =
    typeof traceId === "string" && typeof requestId === "string"
      ? Effect.updateContext(effect, (context: Context.Context<R>) => {
          const call = Context.get(context, CurrentCall);
          const annotations = Context.get(
            context,
            References.CurrentLogAnnotations,
          );
          // Each callback of a call comes through here: all but the first find it entered.
          if (
            call?.db === db &&
            call?.traceId === traceId &&
            call.requestId === requestId &&
            annotations.requestId === requestId &&
            annotations.traceId === traceId &&
            Context.get(context, DashboardIdentity) === dashboard
          )
            return context;
          return context.pipe(
            Context.add(CurrentCall, { db, traceId, requestId }),
            Context.add(DashboardIdentity, dashboard),
            Context.add(References.CurrentLogAnnotations, {
              ...annotations,
              requestId,
              traceId,
            }),
          ) as Context.Context<R>;
        })
      : effect;
  return provided ? Effect.provideContext(inside, provided) : inside;
};
