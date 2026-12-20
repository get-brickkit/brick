import * as React from "react";
import type { Log, RuntimeError } from "@/tutorial/runtime";

const tone: Record<Log["level"], string> = {
  log: "text-foreground",
  info: "text-foreground",
  warn: "text-gopher-ink",
  error: "text-worse",
};

/** What the app printed, and the error that stopped it, if one did. */
export function ConsolePanel({
  logs,
  error,
}: {
  readonly logs: readonly Log[];
  readonly error: RuntimeError | undefined;
}) {
  const end = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [logs, error]);
  return (
    <div
      className="h-full overflow-auto p-3 font-mono text-xs leading-relaxed"
      role="log"
      aria-label="Console"
    >
      {error && (
        <p className="mb-2 whitespace-pre-wrap text-worse" role="alert">
          {error.file
            ? `${error.file}${error.line ? `:${error.line}` : ""} `
            : ""}
          {error.message}
        </p>
      )}
      {logs.length === 0 && !error && (
        <p className="text-muted-foreground">
          The app has printed nothing yet.
        </p>
      )}
      {logs.map((log, index) => (
        <p key={index} className={`whitespace-pre-wrap ${tone[log.level]}`}>
          {log.message}
        </p>
      ))}
      <div ref={end} />
    </div>
  );
}
