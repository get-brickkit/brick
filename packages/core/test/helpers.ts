import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, onTestFinished } from "bun:test";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import * as Brick from "../src";
import { TestApp } from "../src/testing";

const apps: Brick.App[] = [];

/** Stops `app` after the current test. */
export function track<T extends Brick.App>(app: T): T {
  apps.push(app);
  return app;
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

export class Actor extends Context.Service<Actor, { id: string }>()(
  "test/Actor",
) {}
/** Resolves the caller from the `x-user` header, and refuses a call without one. */
export const Signed = Brick.Middleware({
  provides: Actor,
  error: Brick.Unauthorized,
  resolve: ({ request }) => {
    const id = request.headers.get("x-user");
    return id
      ? Effect.succeed({ id })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
  },
  identity: (actor) => ({ id: actor.id }),
});

/** Creates the table of `Brick.auditTable("sqlite")`. */
export const AUDIT_DDL = `create table brick_audit (seq integer primary key autoincrement, id text not null unique, at integer not null, service text not null, action text not null, resource text, record_id text, actor_id text, actor_label text, tenant text, trace_id text, request_id text, meta text)`;

/** A new SQLite file on which `ddl` ran, and a handle to it. Both go once the current test, with its `afterEach` hooks, is done. */
export function sqliteFile(ddl: readonly string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "brick-"));
  const file = join(dir, "db.sqlite");
  const sqlite = new Database(file);
  onTestFinished(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const statement of ddl) sqlite.run(statement);
  return { file, sqlite };
}

/** POST `body` as JSON to `path` on the app, without a port. */
export function postJson(
  app: Pick<Brick.App, "handle">,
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
  app: Pick<Brick.App, "handle">,
  path: string,
  headers: Record<string, string> = {},
) => app.handle(new Request(`http://localhost${path}`, { headers }));

/** `TestApp.layer` for a suite that tests the wire with promises: the app, its `fetch`, and a `cleanup` that stops it. */
export async function effectTestApp(
  options: Pick<Brick.AppOptions, "services" | "layer" | "prefix">,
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
