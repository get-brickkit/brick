import { afterAll, afterEach } from "bun:test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime } from "effect";
import {
  brick,
  type AnyMiddleware,
  defineDatabase,
  defineService,
  syncSchema,
  type BrickApp,
  toWireError,
} from "../src";
import { asFailure } from "../src/errors";

/**
 * The URL of the Postgres a suite needs, or `undefined` to skip it. A skip is
 * announced, and under CI (which provides the database) a missing one fails.
 */
export function requireDatabase(suite: string): string | undefined {
  const url = process.env.TEST_DATABASE_URL;
  if (url) return url;
  const reason = `${suite}: skipped, TEST_DATABASE_URL is not set`;
  if (process.env.CI) throw new Error(`${reason} (CI must provide it)`);
  console.warn(`[skip] ${reason}`);
  return undefined;
}

let serial = 0;
/** A short name that no other test, run or process has used, for tables and types. */
export const unique = () =>
  `${Date.now().toString(36)}_${++serial}_${randomUUID().slice(0, 6)}`;

const drops: string[] = [];
/** Runs these statements, in order, after the file's tests, to remove what they made. */
export function cleanupAfterAll(...statements: string[]): void {
  drops.push(...statements);
}

async function dropEverything() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || drops.length === 0) return;
  const admin = defineDatabase({ postgres: url, tables: {} });
  const runtime = ManagedRuntime.make(admin.layer);
  try {
    const db: any = await runtime.runPromise(admin.Database);
    // A failed statement must not leave the later ones undone: run all, then raise the first failure.
    const failures: unknown[] = [];
    for (const statement of drops.splice(0))
      await runtime
        .runPromise(db.execute(sql.raw(statement)))
        .catch((error: unknown) => void failures.push(error));
    if (failures.length > 0) throw failures[0];
  } finally {
    await runtime.dispose();
  }
}

const runtimes: { dispose(): Promise<void> }[] = [];
const apps: BrickApp[] = [];

async function disposeFixtures() {
  for (const app of apps.splice(0)) await app.stop();
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
}

/**
 * Call once at the top of a test file: its fixtures are closed after each test,
 * and what they made is dropped after the last. Hooks set in a shared module
 * would only reach the first file that loads it.
 */
export function useDatabase(): void {
  afterEach(disposeFixtures);
  afterAll(dropEverything);
}

/**
 * A service over a Postgres database holding `tables`, which `syncSchema`
 * creates and the file's last test drops. `run` runs an effect on that
 * database; `fails` returns the error of an effect that must fail; `db` runs a
 * query of the test's own; `app` serves the service over HTTP.
 */
export function postgresFixture<const TTables extends Record<string, unknown>>(
  url: string,
  tables: TTables,
  options: { middleware?: readonly AnyMiddleware[]; max?: number } = {},
) {
  const database = defineDatabase({ postgres: url, tables, max: options.max });
  const service = defineService(`pg_${unique()}`, {
    database,
    ...(options.middleware && { middleware: options.middleware }),
  });
  const migrate = Layer.effectDiscard(syncSchema(database)).pipe(
    Layer.provide(database.layer),
  );
  const runtime = ManagedRuntime.make(Layer.merge(database.layer, migrate));
  runtimes.push(runtime);
  cleanupAfterAll(
    `drop table if exists ${Object.values(tables)
      .map((table) => `"${(table as any)[Symbol.for("drizzle:Name")]}"`)
      .join(", ")} cascade`,
  );
  const run = (effect: Effect.Effect<any, any, any>): Promise<any> =>
    runtime.runPromise(effect);
  return {
    database,
    service,
    runtime,
    run,
    fails: (effect: Effect.Effect<any, any, any>): Promise<any> =>
      run(Effect.flip(effect)).then((failure) => {
        const known = asFailure(failure);
        return known
          ? { ...toWireError(known), _tag: (known as { _tag: string })._tag }
          : failure;
      }),
    db: (use: (db: any) => Effect.Effect<any, any, any>): Promise<any> =>
      run(Effect.flatMap(database.Database, use)),
    app(): BrickApp {
      const app = brick({
        services: [service],
        layer: migrate,
        docs: false,
        requestLogging: false,
      });
      apps.push(app);
      return app;
    },
  };
}

/**
 * The messages of a failed query and of what it was caused by, down to
 * Postgres's own, as one text. A drizzle query error says only which query
 * failed; the server's reason sits several causes down.
 */
export function messagesOf(error: unknown, seen = new Set<unknown>()): string {
  if (typeof error !== "object" || error === null || seen.has(error)) return "";
  seen.add(error);
  const e = error as {
    message?: unknown;
    cause?: unknown;
    reason?: unknown;
    reasons?: { error?: unknown }[];
  };
  return [
    typeof e.message === "string" ? e.message : "",
    messagesOf(e.cause, seen),
    messagesOf(e.reason, seen),
    ...(e.reasons ?? []).map((reason) => messagesOf(reason.error, seen)),
  ]
    .filter(Boolean)
    .join(" | ");
}
