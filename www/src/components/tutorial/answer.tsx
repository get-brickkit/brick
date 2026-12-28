import { EyeIcon, EyeOffIcon } from "@/components/icons";
import * as React from "react";
import { SourceCode } from "@/components/source-code";
import type { Lesson } from "@/lib/tutorial";
import { lineDiff } from "@/tutorial/diff";
import type { LearnerPath } from "@/tutorial/protocol";

/** The answer to a lesson, hidden until asked for: what changes in each file, from the start to the solution. */
export function Answer({
  lesson,
  onUse,
  used,
}: {
  readonly lesson: Lesson;
  readonly onUse: () => void;
  readonly used: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const files = React.useMemo(
    () =>
      Object.entries(lesson.solution).flatMap(([path, after]) => {
        const before = lesson.start[path as LearnerPath] ?? "";
        if (before === after) return [];
        const lines = lineDiff(before, after);
        return [
          {
            path,
            code: lines.map((line) => line.text).join("\n"),
            classes: lines.map((line) =>
              line.kind === "same" ? undefined : `diff ${line.kind}`,
            ),
          },
        ];
      }),
    [lesson],
  );

  return (
    <div className="mt-8">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="inline-flex h-8 items-center gap-1.5 border border-border px-3 text-sm transition-colors hover:border-foreground/25"
      >
        {open ? "Hide answer" : "Show answer"}
        {open ? (
          <EyeOffIcon className="size-3.5" />
        ) : (
          <EyeIcon className="size-3.5" />
        )}
      </button>
      {open && (
        <div className="mt-4 space-y-4">
          {files.map((file) => (
            <div key={file.path}>
              <p className="font-mono text-xs text-muted-foreground">
                {file.path}
              </p>
              <div className="lesson-code lesson-diff not-fumadocs-codeblock !mt-1.5">
                <SourceCode code={file.code} lineClasses={file.classes} />
              </div>
            </div>
          ))}
          <button
            type="button"
            onClick={onUse}
            disabled={used}
            className="inline-flex h-8 items-center border border-border px-3 text-sm transition-colors hover:border-foreground/25 disabled:opacity-50"
          >
            {used
              ? "The answer is in the editor"
              : "Put the answer in the editor"}
          </button>
        </div>
      )}
    </div>
  );
}
