import { CheckIcon, CopyIcon, XIcon } from "lucide-react";
import * as React from "react";

import { useCopy } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { trackEvent } from "@/lib/analytics";

/** Brick and the peers every app needs. */
export const INSTALL =
  "bun add @brickkit/core @brickkit/cli effect drizzle-orm@1.0.0-rc.6";

export function InstallCommand({
  command = INSTALL,
  className,
}: {
  command?: string;
  className?: string;
}) {
  const text = React.useRef<HTMLSpanElement>(null);
  const { status, copy } = useCopy(command, text);
  return (
    <button
      type="button"
      aria-label={`Copy "${command}"`}
      onClick={() =>
        void copy().then((ok) => {
          if (ok) trackEvent("copy-install-command", { command });
        })
      }
      className={cn(
        "group inline-flex h-11 max-w-full items-center gap-3 rounded-lg border bg-card pr-3 pl-4 font-mono text-[13.5px] transition-colors hover:border-foreground/25",
        className,
      )}
    >
      <span className="text-gopher-ink select-none">$</span>
      <span ref={text} className="min-w-0 truncate">
        {command}
      </span>
      <span className="ml-2 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground">
        {status === "copied" ? (
          <CheckIcon className="size-4" />
        ) : status === "failed" ? (
          <span className="flex items-center gap-1.5 text-xs">
            <XIcon className="size-4" />
            Copy manually
          </span>
        ) : (
          <CopyIcon className="size-4" />
        )}
      </span>
      <span role="status" className="sr-only">
        {status === "copied" && "Copied"}
        {status === "failed" &&
          "Copy failed. The command is selected, press Ctrl+C or Cmd+C to copy it."}
      </span>
    </button>
  );
}
