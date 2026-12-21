export interface RequestLoggingOptions {
  /** Turn it off without removing the option (default true). */
  enabled?: boolean;
  /** Where each line goes (default: the console). */
  logger?: (message: string) => void;
}

/** One log line: `METHOD /path → status (Nms)`. */
export const formatLog = (
  method: string,
  path: string,
  status: string | number,
  elapsedMs: number,
): string => `${method} ${path} → ${String(status)} (${elapsedMs}ms)`;

/**
 * The sink the options name: `undefined` when logging is off (`false`, or
 * `enabled: false`), else the `logger` or `console.log`.
 */
export const loggerOf = (
  options: boolean | RequestLoggingOptions,
): ((message: string) => void) | undefined =>
  options === false || (options !== true && options.enabled === false)
    ? undefined
    : options === true
      ? console.log
      : (options.logger ?? console.log);

type Handler = (request: Request) => Response | Promise<Response>;

/**
 * Wraps a fetch handler so each request is logged as
 * `METHOD /path → status (Nms)`: for the routes you serve yourself around
 * `app.fetch`, as `Brick.App` logs its own. A handler that throws is logged as 500
 * and the error goes on.
 *
 * @example
 * Bun.serve({ fetch: requestLoggingPlugin()(app.fetch) });
 */
export function requestLoggingPlugin(
  options: RequestLoggingOptions = {},
): <F extends Handler>(handler: F) => F {
  const log = loggerOf(options);
  return <F extends Handler>(handler: F) =>
    (log
      ? async (request: Request) => {
          const started = Date.now();
          const path = new URL(request.url).pathname;
          try {
            const response = await handler(request);
            log(
              formatLog(
                request.method,
                path,
                response.status,
                Date.now() - started,
              ),
            );
            return response;
          } catch (error) {
            log(formatLog(request.method, path, 500, Date.now() - started));
            throw error;
          }
        }
      : handler) as F;
}
