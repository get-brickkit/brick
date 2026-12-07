import { Cause, Logger, References } from "effect";
import { defaultLogger } from "./context";
import { recordLog } from "./telemetry";

const LEVELS = {
  Fatal: "error",
  Error: "error",
  Warn: "warn",
  Info: "info",
  Debug: "debug",
  Trace: "debug",
} as const;

/**
 * The Effect `Logger` a Brick app runs with: `Effect.log`, `logError` and the
 * rest print each line as `[LEVEL] message`, and while a dashboard collects
 * logs a line written in a traced call becomes an event on its span instead.
 * A call's `requestId` and `traceId` follow the line as annotations: printed
 * after the message, and left off a captured line, whose span has them already.
 *
 * `brick()` installs it in the app's runtime. A logger your own `layer`
 * provides replaces it. To log the same way in a runtime of your own, provide
 * `Logger.layer([brickLogger])`.
 */
export const brickLogger: Logger.Logger<unknown, void> = Logger.make(
  ({ message, logLevel, cause, fiber }) => {
    const args: unknown[] = Array.isArray(message) ? [...message] : [message];
    if (cause.reasons.length) args.push(Cause.pretty(cause));
    const level = LEVELS[logLevel as keyof typeof LEVELS] ?? "info";
    const { requestId, traceId, ...own } = fiber.getRef(
      References.CurrentLogAnnotations,
    );
    const hasOwn = Object.keys(own).length > 0;
    if (recordLog(level, hasOwn ? [...args, own] : args)) return;
    const all = {
      ...(requestId !== undefined && { requestId }),
      ...(traceId !== undefined && { traceId }),
      ...own,
    };
    defaultLogger[level](...(Object.keys(all).length ? [...args, all] : args));
  },
);
