/** The logger of an action's `ctx`. */
export interface Logger {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
  debug: (...args: any[]) => void;
}

/** A logger that prints to the console, each line starting with `[LEVEL]`. */
export function createLogger(): Logger {
  return {
    info: (...args) => console.log("[INFO]", ...args),
    warn: (...args) => console.warn("[WARN]", ...args),
    error: (...args) => console.error("[ERROR]", ...args),
    debug: (...args) => console.debug("[DEBUG]", ...args),
  };
}

/** The fields every action's `ctx` has. */
export interface BaseContext {
  request: Request;
  logger: Logger;
  traceId: string;
  requestId: string;
}

/** What a caller of `action.run` may carry into the call's `ctx`. */
export type CallContext = Partial<BaseContext> & { user?: unknown };

const DEFAULT_REQUEST = new Request("http://localhost");
/** What `ctx.logger` is when the caller gives none. */
export const defaultLogger = createLogger();
const newId = (kind: "tr" | "req") => `${kind}_${crypto.randomUUID()}`;

/** The caller's `x-trace-id` and `x-request-id` headers, else fresh ids. Both are echoed on the response. */
export function requestIds(headers: Headers): {
  traceId: string;
  requestId: string;
} {
  return {
    traceId: headers.get("x-trace-id") || newId("tr"),
    requestId: headers.get("x-request-id") || newId("req"),
  };
}

/** The framework fields of a context: what the caller gave, the rest defaulted. */
export function baseContext(fields: CallContext = {}): BaseContext {
  return {
    request: fields.request ?? DEFAULT_REQUEST,
    logger: fields.logger ?? defaultLogger,
    traceId: fields.traceId ?? newId("tr"),
    requestId: fields.requestId ?? newId("req"),
  };
}
