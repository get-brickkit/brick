import { CheckIcon, CopyIcon, XIcon } from "lucide-react";
import * as React from "react";

import { trackEvent } from "@/lib/analytics";
import { useCopy } from "@/lib/clipboard";

/** Copies the post's `.md` twin: the post as a prompt for a coding agent. */
export function CopyPromptButton({ url }: { url: string }) {
  const { status, copy } = useCopy(async () => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response.text();
  }, React.useRef(null));
  return (
    <button
      type="button"
      onClick={() =>
        void copy().then((ok) => {
          if (ok) trackEvent("blog-copy-prompt", { url });
        })
      }
      className="inline-flex h-9 items-center gap-2 rounded-lg border bg-card px-3 text-sm transition-colors hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {status === "copied" ? (
        <CheckIcon className="size-4" aria-hidden="true" />
      ) : status === "failed" ? (
        <XIcon className="size-4" aria-hidden="true" />
      ) : (
        <CopyIcon className="size-4" aria-hidden="true" />
      )}
      {status === "copied"
        ? "Copied"
        : status === "failed"
          ? "Copy failed"
          : "Copy as prompt"}
      <span role="status" className="sr-only">
        {status === "copied" && "Prompt copied to the clipboard"}
        {status === "failed" &&
          "Copy failed. Open the post as markdown instead."}
      </span>
    </button>
  );
}
