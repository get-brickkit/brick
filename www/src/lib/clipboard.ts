import * as React from "react";

export type CopyStatus = "idle" | "copied" | "failed";

/**
 * Copy text. When the Clipboard API is missing or refuses (insecure context,
 * denied permission), select `fallback` so the reader only presses Cmd/Ctrl+C.
 */
export async function copyText(
  text: string | Promise<string>,
  fallback?: Element | null,
): Promise<boolean> {
  try {
    // Safari only allows a write inside the click, so a pending text goes in as a promise.
    if (typeof text !== "string" && typeof ClipboardItem !== "undefined") {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })),
        }),
      ]);
    } else {
      await navigator.clipboard.writeText(await text);
    }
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

/** Copy a PNG as a picture, so it pastes into a design tool or a post. */
export async function copyImage(url: string): Promise<boolean> {
  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        "image/png": fetchOk(url).then((response) => response.blob()),
      }),
    ]);
    return true;
  } catch {
    return false;
  }
}

/** A file from this site. An error page is not the file, so it throws. */
export async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response;
}

/** Copy state for a button that copies text. */
export function useCopy(
  text: string | (() => Promise<string>),
  fallback: React.RefObject<Element | null>,
) {
  return useCopyStatus(() =>
    copyText(typeof text === "string" ? text : text(), fallback.current),
  );
}

/** Copy state for a button: "copied" for 1.5 s or "failed" for 4 s, then "idle". */
export function useCopyStatus(run: () => Promise<boolean>) {
  const [status, setStatus] = React.useState<CopyStatus>("idle");
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  React.useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    const ok = await run();
    setStatus(ok ? "copied" : "failed");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus("idle"), ok ? 1500 : 4000);
    return ok;
  };
  return { status, copy };
}
