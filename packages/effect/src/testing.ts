import { brick, type BrickApp, type BrickOptions } from "./server";

export interface TestApp {
  app: BrickApp;
  /** `fetch` against the app, without a port: `await fetch("/api/orders/ship", { method: "POST" })`. */
  fetch(path: string | URL, init?: RequestInit): Promise<Response>;
  /** Stops the app and releases its layer and databases. */
  cleanup(): Promise<void>;
}

/** Build an app for a test, with request logging off, a `fetch` that needs no port, and a cleanup. */
export function createTestApp(
  options: Pick<BrickOptions, "services" | "layer" | "prefix">,
): TestApp {
  const app = brick({ requestLogging: false, ...options });
  return {
    app,
    fetch: (path, init) =>
      app.handle(new Request(new URL(path, "http://localhost"), init)),
    cleanup: () => app.stop(),
  };
}
