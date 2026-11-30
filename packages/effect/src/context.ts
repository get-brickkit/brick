import {
  dashboardIdentity,
  type DashboardIdentity,
} from "./dashboard-identity";
import { recordLog } from "./telemetry";

/** The logger of an action's `ctx`. */
export interface Logger {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
  debug: (...args: any[]) => void;
}

/**
 * A logger that prints to the console, each line starting with `[LEVEL]`. While
 * a dashboard collects logs, a line logged in a traced call becomes an event on
 * its span, and is not printed.
 */
export function createLogger(): Logger {
  const level =
    (name: keyof Logger, print: (...args: any[]) => void) =>
    (...args: any[]) => {
      if (!recordLog(name, args)) print(`[${name.toUpperCase()}]`, ...args);
    };
  return {
    info: level("info", (...args) => console.log(...args)),
    warn: level("warn", (...args) => console.warn(...args)),
    error: level("error", (...args) => console.error(...args)),
    debug: level("debug", (...args) => console.debug(...args)),
  };
}

/** The fields every action's `ctx` has. */
export interface BaseContext {
  request: Request;
  logger: Logger;
  traceId: string;
  requestId: string;
  /** The name of the service that called this one through `useService(service, { from })`. With `from`, a `caller` in the call's own context is ignored. In-process code that calls `action.run(input, { caller })` or `useService` without `from` sets it freely, as in core: an HTTP request never does, so trust it only for calls from your own code. */
  caller?: string;
  /** Set when the request came through the dashboard's `/app/*` proxy, signed by the dashboard: `user` is who `dashboard.auth.authorize` let in. */
  dashboard?: DashboardIdentity;
}

/**
 * What a caller of `action.run` may carry into the call's `ctx`. `deps` replaces
 * some of the service's own for this call, such as a fake in a test.
 */
export type CallContext = Partial<BaseContext> & {
  user?: unknown;
  deps?: Readonly<Record<string, unknown>>;
};

const DEFAULT_REQUEST = new Request("http://localhost");
/** What `ctx.logger` is when the caller gives none. */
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
    logger: fields.logger ?? defaultLogger,
    traceId: fields.traceId ?? newId("tr"),
    requestId: fields.requestId ?? newId("req"),
    ...(fields.caller !== undefined && { caller: fields.caller }),
    ...(dashboard && { dashboard }),
  };
}
