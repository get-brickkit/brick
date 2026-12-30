# Schedules

Docs: `https://www.brickkit.dev/docs/schedules.md`, `/docs/guides/run-a-nightly-cleanup.md`, `/docs/guides/test-with-a-fake-clock.md`, `/docs/cli/schedules.md`

Schedules are a package of their own: `bun add @brickkit/core @brickkit/schedules`, with the same version for every `@brickkit` package.

```ts title="src/auth.ts"
import * as Brick from "@brickkit/core";
import { schedule, scheduleTable } from "@brickkit/schedules";
import { lt } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Clock, Config } from "effect";

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});
export const database = Brick.Database("accounts", {
  sqlite: Config.String("DATABASE_FILE"), // :memory: in .env.test
  tables: { sessions, schedules: scheduleTable("sqlite") },
});
export const accounts = Brick.Service("accounts", { database });

schedule(accounts, {
  name: "delete-expired-sessions",
  cron: "0 3 * * *",
  timeZone: "Europe/Berlin",
  maxAttempts: 3, // the default
  run: function* ({ ctx }) {
    const now = new Date(yield* Clock.currentTimeMillis);
    yield* ctx.db.delete(sessions).where(lt(sessions.expiresAt, now));
  },
});
```

- `schedule(service, { name, cron, timeZone, run })` runs at a time of day. `{ name, every: "6h", run }` runs that long after the last run finished. A schedule takes one of the two.
- One database of the app needs a `scheduleTable()`, from `@brickkit/schedules` too.
- `service.schedule` and `Brick.scheduleTable` are gone. An app that calls them follows `https://www.brickkit.dev/docs/upgrade-from-0-21.md`.
- `run` receives the run and `ctx.db`. What else it reads from the layer must be in the service's `uses`: see `layers.md`.
- Never write a job with `setInterval`. A schedule runs once per due time across all processes, survives restarts and retries failures.
- A failed run is tried again up to `maxAttempts` times in all (3 by default). The first wait is `backoff` (`"1m"`), and it doubles.
- `slot` is the time that the run was due, as an ISO string, and not the time now. After downtime it is the oldest missed time. For "now", read the Effect `Clock`, as above.
- `runKey` is the same on every retry. Use it as an idempotency key.
- `catchUp: "skip"` skips a due time that no process was up for. The default, `"once"`, runs it once.
- `jitter: "5m"` adds a random delay, and `enabled: false` stops the schedule.
- A failure logs the full `Cause`.
- `run` has no request and no actor. Provide a system actor to call a guarded action: see `auth.md`.
- An `api` process runs no schedules: see `background.md`.
- `run: durable(run)`, of `@brickkit/workflows`, makes `run` durable: see `workflows.md`.
- `brick schedules` lists them, and `brick schedules --run <name>` makes one due now.
- On Cloudflare, some intervals are refused: see `hosting.md`.

## Test a schedule

In a test, nothing runs a schedule by itself. Move the clock, then call `events.schedules.drain()`.

```ts title="src/auth.test.ts"
import { syncSchema } from "@brickkit/core";
import { TestApp } from "@brickkit/core/testing";
import { expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { accounts, database, sessions } from "./auth";

const app = TestApp.layer({
  services: [accounts],
  layer: Layer.effectDiscard(syncSchema(database)).pipe(
    Layer.provide(database.layer),
  ),
  events: { dispatch: { timer: false } },
});

it("deletes expired sessions at 03:00", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { events } = yield* TestApp;
      const runDue = Effect.promise(() => events.schedules.drain());
      const db = yield* database.Database;
      yield* db.insert(sessions).values({ id: "old", expiresAt: new Date(0) });

      expect(yield* runDue).toBe(0); // stores the next 03:00
      yield* TestClock.adjust("1 day");
      expect(yield* runDue).toBe(1);
      expect(yield* db.select().from(sessions)).toEqual([]);
    }).pipe(Effect.provide(app)),
  ));
```

- Call `drain()` once before you move the clock. The first call stores the next due time of a `cron` schedule.
- `events.schedules.trigger(name)` makes one due now, then `drain()` runs it.
- On Postgres, the database's `now()` decides when a schedule is due, and `TestClock` does not move it. Use `trigger` there.
