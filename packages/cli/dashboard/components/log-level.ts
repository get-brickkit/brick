import type { Html } from "@effect/ui/html";
import type { LogLevel } from "../logs";

const LEVEL_TEXT: Record<LogLevel, string> = {
  debug: "text-muted-foreground",
  info: "text-foreground",
  warn: "text-amber-600 dark:text-amber-400",
  error: "text-destructive",
};

/** A log line's level, in the color its severity calls for. */
export const LogLevelLabel = <M>(h: Html.H<M>, level: LogLevel) =>
  h.span
    .class("font-mono text-[10px] font-semibold uppercase", LEVEL_TEXT[level])
    .children(level);
