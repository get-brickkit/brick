import * as React from "react";

export type CopyStatus = "idle" | "copied" | "failed";

/**
 * Copy text. When the Clipboard API is missing or refuses (insecure context,
 * denied permission), select `fallback` so the reader only presses Cmd/Ctrl+C.
 */
export async function copyText(
  text: string,
  fallback?: Element | null,
): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const view = fallback?.ownerDocument.defaultView;
    if (fallback && view) {
      const range = view.document.createRange();
      range.selectNodeContents(fallback);
      const selection = view.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    return false;
  }
}

/** Copy state for a button: "copied" or "failed" for 1.5 s, then "idle". */
export function useCopy(
  text: string,
  fallback: React.RefObject<Element | null>,
) {
  const [status, setStatus] = React.useState<CopyStatus>("idle");
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  React.useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    const ok = await copyText(text, fallback.current);
    setStatus(ok ? "copied" : "failed");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus("idle"), ok ? 1500 : 4000);
    return ok;
  };
  return { status, copy };
}
