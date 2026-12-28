import { CheckIcon, PlayIcon, XIcon } from "@/components/icons";
import * as React from "react";
import type { CheckResult } from "@/tutorial/protocol";

/** The assignment's checks. Each shows a tick or a cross, and a failing one says what to change. */
export function ChecksPanel({
  results,
  running,
  onRun,
  next,
}: {
  readonly results: readonly CheckResult[] | undefined;
  readonly running: boolean;
  readonly onRun: () => void;
  /** The link that follows the lesson, shown when every check passes. */
  readonly next: React.ReactNode;
}) {
  const allPassed =
    results !== undefined && results.length > 0 && results.every((r) => r.ok);
  return (
    <section aria-label="Checks" className="border-t bg-card">
      <div className="flex items-center justify-between gap-3 px-4 py-2.5">
        <h2 className="label">Checks</h2>
        <button
          type="button"
          onClick={onRun}
          disabled={running}
          className={`home-button ${allPassed ? "home-button-secondary" : "home-button-primary"} !min-h-8 !px-3 text-xs disabled:opacity-60`}
        >
          {running ? "Running…" : "Run checks"} <PlayIcon className="size-3" />
        </button>
      </div>
      <ul
        className="max-h-56 space-y-1 overflow-auto px-4 pb-3 text-sm"
        aria-live="polite"
      >
        {results === undefined && (
          <li className="text-xs text-muted-foreground">
            Run the checks to see which tasks are done.
          </li>
        )}
        {(results ?? []).map((result) => (
          <li key={result.title} className="flex gap-2">
            {result.ok ? (
              <CheckIcon
                aria-label="Passed"
                className="mt-1 size-3.5 shrink-0 text-better"
              />
            ) : (
              <XIcon
                aria-label="Failed"
                className="mt-1 size-3.5 shrink-0 text-worse"
              />
            )}
            <span className="min-w-0">
              {result.title}
              {result.ok === false && (
                <span className="block text-xs text-muted-foreground">
                  {result.message}
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
      {allPassed && (
        <div className="flex items-center justify-between gap-3 border-t px-4 py-2.5 text-sm">
          <span className="text-better">Every check passes.</span>
          {next}
        </div>
      )}
    </section>
  );
}
