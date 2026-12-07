import { afterEach } from "bun:test";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import type { BrickApp, BrickOptions } from "../src";
import { TestApp } from "../src/testing";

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

/** `TestApp.layer` for a suite that tests the wire with promises: the app, its `fetch`, and a `cleanup` that stops it. */
export async function effectTestApp(
  options: Pick<BrickOptions, "services" | "layer" | "prefix" | "secrets">,
) {
  const scope = await Effect.runPromise(Scope.make());
  const context = await Effect.runPromise(
    Layer.buildWithScope(TestApp.layer(options), scope),
  );
  const { app, fetch } = Context.get(context, TestApp);
  return {
    app,
    fetch,
    cleanup: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

/** The URL in `env`, or undefined (with a note) when unset; CI must provide it. */
export function requireService(
  env: "TEST_DATABASE_URL" | "REDIS_URL",
  suite: string,
): string | undefined {
  const url = process.env[env];
  if (url) return url;
  const reason = `${suite}: skipped, ${env} is not set`;
  if (process.env.CI) throw new Error(`${reason} (CI must provide it)`);
  console.warn(`[skip] ${reason}`);
  return undefined;
}

/** Whether a Redis server answers at `url` within half a second. */
export async function redisReachable(url: string): Promise<boolean> {
  const probe = new Bun.RedisClient(url, {
    autoReconnect: false,
    connectionTimeout: 500,
  });
  const ok = await probe.connect().then(
    () => true,
    () => false,
  );
  probe.close();
  return ok;
}
