import { CheckIcon, CopyIcon, XIcon } from "@/components/icons";
import * as React from "react";

import { trackEvent } from "@/lib/analytics";
import { useCopy } from "@/lib/clipboard";

/** Copies a prompt for a coding agent. The prompt opens under the button for who wants to read it, or cannot copy. */
export function CopyPrompt({ prompt }: { prompt: string }) {
  const text = React.useRef<HTMLPreElement>(null);
  const { status, copy } = useCopy(prompt, text);
  const Icon =
    status === "copied" ? CheckIcon : status === "failed" ? XIcon : CopyIcon;
  return (
    <div className="agent-prompt">
      <button
        type="button"
        className="home-button home-button-primary"
        aria-live="polite"
        onClick={() =>
          void copy().then((ok) => {
            if (ok) trackEvent("copy-agent-prompt");
            // The text is selected then, so show it.
            else text.current?.closest("details")?.setAttribute("open", "");
          })
        }
      >
        <Icon className="size-4" aria-hidden="true" />
        {status === "copied"
          ? "Copied"
          : status === "failed"
            ? "Copy failed. Copy it below"
            : "Copy the prompt"}
      </button>
      <details>
        <summary>Read the prompt</summary>
        <pre ref={text} role="region" aria-label="Agent prompt" tabIndex={0}>
          {prompt}
        </pre>
      </details>
    </div>
  );
}
