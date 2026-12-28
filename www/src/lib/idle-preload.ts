import { useRouter } from "@tanstack/react-router";
import * as React from "react";

/** Gets the docs when the browser has nothing else to do, so that the first click on them opens at once. */
export function useIdlePreload() {
  const router = useRouter();
  React.useEffect(() => {
    const { connection } = navigator as { connection?: { saveData?: boolean } };
    if (connection?.saveData) return;
    const preload = () => {
      // A miss costs nothing: the click loads the page itself.
      router
        .preloadRoute({ to: "/docs/$", params: { _splat: "" } })
        .catch(() => {});
    };
    // Safari has no requestIdleCallback.
    if (typeof requestIdleCallback === "undefined") {
      const timer = setTimeout(preload, 1500);
      return () => clearTimeout(timer);
    }
    const idle = requestIdleCallback(preload, { timeout: 4000 });
    return () => cancelIdleCallback(idle);
  }, [router]);
}
