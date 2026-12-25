import { afterEach } from "bun:test";
import { sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime } from "effect";
import * as Brick from "../src";

const runtimes: { dispose(): Promise<void> }[] = [];
const apps: Brick.App[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  for (const app of apps.splice(0)) await app.stop();
});

let sequence = 0;

/**
 * A service over a fresh in-memory SQLite database holding `tables`, created
 * with `ddl`. `run` runs an effect on that database; `fails` returns the error
 * of an effect that must fail, as the wire carries it (`code`, `status`, `message`, `details`) with its `_tag`; `app` serves the service over HTTP, on its own
 * database.
 */
export function sqliteFixture<const TTables extends Record<string, unknown>>(
  tables: TTables,
  ddl: readonly string[],
  serviceOptions: { middleware?: readonly Brick.AnyMiddleware[] } = {},
) {
  const database = Brick.Database("main", { tables, sqlite: ":memory:" });
  const service = Brick.Service(`crud_${sequence++}`, {
    database,
    ...serviceOptions,
  });
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db) =>
      Effect.forEach(ddl, (statement) => db.run(sql.raw(statement))),
    ),
  ).pipe(Layer.provide(database.layer));
  const runtime = ManagedRuntime.make(Layer.merge(database.layer, migrate));
  runtimes.push(runtime);
  const run = (effect: Effect.Effect<any, any, any>): Promise<any> =>
    runtime.runPromise(effect);
  return {
    database,
    service,
    run,
    fails: (effect: Effect.Effect<any, any, any>): Promise<any> =>
      run(Effect.flip(effect)).then((failure) =>
        typeof failure?._tag === "string"
          ? { ...Brick.toWireError(failure), _tag: failure._tag }
          : failure,
      ),
    /** Query the database directly, as a test's own check. */
    db: (use: (db: any) => Effect.Effect<any, any, any>): Promise<any> =>
      run(Effect.flatMap(database.Database, use)),
    app(options: { storage?: Brick.AppOptions["storage"] } = {}): Brick.App {
      const app = Brick.App({
        services: [service],
        layer: migrate,
        docs: false,
        requestLogging: false,
        ...options,
      });
      apps.push(app);
      return app;
    },
  };
}

export const json = (
  app: { handle(request: Request): Response | Promise<Response> },
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

/** The ids of each page of `api.list`, following `nextCursor`. It stops at 20 pages, so a cursor that never ends fails the test and does not hang it. */
export async function walk(
  { api, run }: { api: any; run(effect: any): Promise<any> },
  input: Record<string, unknown>,
): Promise<any[][]> {
  const pages: any[][] = [];
  let cursor: string | null = null;
  do {
    const page: any = await run(api.list.run({ ...input, cursor }));
    pages.push(page.items.map((item: { id: unknown }) => item.id));
    cursor = page.nextCursor;
  } while (cursor && pages.length < 20);
  return pages;
}
