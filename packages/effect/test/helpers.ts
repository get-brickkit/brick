import { afterEach } from "bun:test";
import type { BrickApp } from "../src";

const apps: BrickApp[] = [];

/** Stops `app` after the current test. */
export function track<T extends BrickApp>(app: T): T {
  apps.push(app);
  return app;
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** POST `body` as JSON to `path` on the app, without a port. */
export function postJson(
  app: Pick<BrickApp, "handle">,
  path: string,
  body: unknown = {},
  headers: Record<string, string> = {},
): Promise<Response> {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

export const get = (
  app: Pick<BrickApp, "handle">,
  path: string,
  headers: Record<string, string> = {},
) => app.handle(new Request(`http://localhost${path}`, { headers }));
