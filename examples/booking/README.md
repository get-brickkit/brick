# Booking example

A small scheduling backend, a minimal cal.com, built on `@brickkit/core`. A host offers event types, a guest books a slot, and a durable workflow reminds the guest 24 hours before the start.

Each host is open 09:00 to 17:00 UTC, an event type's slots follow its duration from 09:00, and a guest may book up to 90 days ahead. Every day and time is UTC.

## What it shows

| Part                                                                                                    | What it shows                                                                                                                                                              | Docs                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`host.resource.ts`](src/services/scheduling/resources/host/host.resource.ts), `event-type.resource.ts` | `crud()` over two tables: anyone reads, a write needs the admin key, a host's email is never read, and a hook refuses an event type for a missing host                     | [Resources and CRUD](https://www.brickkit.dev/docs/resources-and-crud), [Guards](https://www.brickkit.dev/docs/guards)                               |
| [`admin.ts`](src/admin.ts), [`secrets.ts`](src/secrets.ts)                                              | A middleware that reads `x-admin-key` and compares it with `ADMIN_KEY`, a `Config` that the app lists in `config`, and the CRUD guard that asks for it on writes           | [Authentication](https://www.brickkit.dev/docs/authentication), [Configuration and secrets](https://www.brickkit.dev/docs/configuration-and-secrets) |
| [`book.action.ts`](src/services/scheduling/actions/book.action.ts)                                      | Checks the slot, fails with the typed `SlotTaken` error (409), inserts the booking and records `bookingCreated` in one transaction. A partial unique index backs the check | [Errors](https://www.brickkit.dev/docs/errors), [Events and listeners](https://www.brickkit.dev/docs/events-and-listeners)                           |
| [`availability.action.ts`](src/services/scheduling/actions/availability.action.ts)                      | A `GET` action that lists the free slots of a `YYYY-MM-DD` day, reading only that day's bookings                                                                           | [Services and actions](https://www.brickkit.dev/docs/services-and-actions)                                                                           |
| [`cancel.action.ts`](src/services/scheduling/actions/cancel.action.ts)                                  | Cancels a booking with one conditional `UPDATE` and records `bookingCancelled` once                                                                                        | [Events and listeners](https://www.brickkit.dev/docs/events-and-listeners)                                                                           |
| [`send-reminder.listener.ts`](src/services/scheduling/listeners/send-reminder.listener.ts)              | A workflow listener: a durable sleep until 24 hours before the start, then a retried activity with a typed `ReminderFailed` error                                          | [Workflows](https://www.brickkit.dev/docs/workflows)                                                                                                 |
| [`audit-cancellation.listener.ts`](src/services/scheduling/listeners/audit-cancellation.listener.ts)    | A listener that writes an audit line, keyed by `deliveryId` so a redelivery writes nothing twice                                                                           | [Events and listeners](https://www.brickkit.dev/docs/events-and-listeners)                                                                           |
| [`email.ts`](src/email.ts), [`booking-app.ts`](src/booking-app.ts)                                      | `Email` is a `Context.Service` with a typed `EmailUnavailable` error that the app's layer provides: the console in production, a recorder in tests                         | [Layers and dependencies](https://www.brickkit.dev/docs/layers-and-dependencies)                                                                     |
| `rateLimit` on `book`                                                                                   | At most 5 bookings a minute per client address, counted in an in-memory storage                                                                                            | [Rate limits](https://www.brickkit.dev/docs/rate-limits)                                                                                             |
| [`brick.config.ts`](brick.config.ts), [`src/services`](src/services)                                    | The `layout` lint preset: one folder per service, one definition per file                                                                                                  | [Project structure](https://www.brickkit.dev/docs/project-structure), [Lint](https://www.brickkit.dev/docs/cli/lint)                                 |
| [`drizzle/`](drizzle)                                                                                   | The migration `brick db generate` wrote, applied by `migrateDatabase` when the app starts, in `bun run dev` and in the tests                                               | [Migrations](https://www.brickkit.dev/docs/migrations)                                                                                               |
| [`test/booking.test.ts`](test/booking.test.ts)                                                          | HTTP tests on `TestApp`, with a `TestClock` that fires the reminder, retries it and ends the rate limit's window                                                           | [Testing](https://www.brickkit.dev/docs/testing)                                                                                                     |

## Run

```sh
bun install
bun run dev
```

The server listens on port 4100 and stores its data in `.data/booking.sqlite`. It applies the migration in [`drizzle/scheduling`](drizzle/scheduling) when it starts. `bun run dev` sets `ADMIN_KEY` to `dev-admin-key` unless you set it. `brick start` has no default: the app refuses to start without an `ADMIN_KEY`.

Open [`src/services/scheduling`](src/services/scheduling) to follow a request from its route to its file.

## Try it

A guest needs no key. Hosts and event types are written with the admin key, in the `x-admin-key` header. Create a host and an event type of 30 minutes:

```sh
KEY='x-admin-key: dev-admin-key'
curl -s localhost:4100/api/scheduling/host -H 'content-type: application/json' -H "$KEY" \
  -d '{"name":"Ada","email":"ada@example.com"}'
curl -s localhost:4100/api/scheduling/event-type -H 'content-type: application/json' -H "$KEY" \
  -d '{"hostId":"<host id>","title":"Intro call","durationMinutes":30}'
```

Without the key the same calls answer 401. The host's email is never in an answer, and an event type for a host that does not exist answers 404.

List the free slots of a day, then book one. `day` is a `YYYY-MM-DD` string, read as a UTC day:

```sh
DAY=$(date -u -d tomorrow +%F 2>/dev/null || date -u -v+1d +%F)
curl -s "localhost:4100/api/scheduling/availability?eventTypeId=<event type id>&day=$DAY"
curl -s localhost:4100/api/scheduling/book -H 'content-type: application/json' \
  -d "{\"eventTypeId\":\"<event type id>\",\"startsAt\":\"${DAY}T10:00:00Z\",\"guestEmail\":\"guest@example.com\"}"
```

Book the same slot again. The answer is the documented error JSON, with status 409:

```json
{
  "name": "ActionExecutionError",
  "code": "SLOT_TAKEN",
  "message": "That slot is already booked",
  "status": 409,
  "details": { "startsAt": "2026-12-10T10:00:00.000Z" },
  "requestId": "req_1559efaa-121e-4e33-aa9d-241007fcb3ef"
}
```

The slot is gone from `availability`. Cancel the booking with `curl -s localhost:4100/api/scheduling/cancel -H 'content-type: application/json' -d '{"id":"<booking id>"}'`, and the slot comes back.

The reminder goes out through the `Email` service. The development server logs it as `Email to guest@example.com: Reminder: Intro call at …` 24 hours before the start. A booking made less than 24 hours ahead gets its reminder at once. A cancelled booking's workflow still wakes, finds the booking cancelled and sends nothing.

The reminder time is worked out from the clock when the workflow starts, not from when the booking was made, so a delayed delivery does not delay the reminder. If the mail service or the database fails, the activity fails with `ReminderFailed` and retries four times, one second, two, four and eight seconds apart.

## Double bookings

`book` looks for a confirmed booking that overlaps the slot and inserts the new one in the same transaction. On SQLite one writer at a time makes that enough. On Postgres two transactions can both find the slot free, so the table also has a partial unique index, `booking_host_confirmed_start` on `(host_id, starts_at) WHERE status = 'confirmed'`. The second insert writes nothing (`onConflictDoNothing`), which `book` answers as the same `SlotTaken` 409.

The index only stops two bookings that start at the same time. Bookings of different lengths on one host can still overlap, since each event type has its own duration. On Postgres, close that with an exclusion constraint, which needs the `btree_gist` extension:

```sql
ALTER TABLE booking ADD CONSTRAINT booking_no_overlap
  EXCLUDE USING gist (host_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
  WHERE (status = 'confirmed');
```

Or lock the host's row in the transaction first, with `SELECT ... FOR UPDATE`, so bookings for one host take turns.

## Rate limit

`book` allows 5 calls a minute for each client address. The sixth call answers 429 with a `Retry-After` header and the standard error JSON, and `execute` does not run:

```json
{
  "name": "ActionExecutionError",
  "code": "RATE_LIMITED",
  "message": "Too many calls to 'book'; retry in 60 s",
  "status": 429,
  "details": { "retryAfterSeconds": 60 }
}
```

The limit counts in `memory()` storage, which fits one process. Use `redis()` when several processes serve the app.

The app counts by the socket peer, the address that connected to it. It does not read `x-real-ip`: a client that reaches the app directly could send any value there and never meet the limit. Behind a proxy the peer is the proxy, so every guest would share one limit. In that case, set `clientIp` to read the header, and only when the peer is a proxy you run:

```ts
import type * as Brick from "@brickkit/core";

const trustedProxies = new Set(["10.0.0.1", "10.0.0.2"]);

const clientIp: Brick.ClientIp = ({ request, peer }) =>
  peer !== undefined && trustedProxies.has(peer)
    ? (request.headers.get("x-real-ip") ?? peer)
    : peer;
```

The tests provide the address the way a proxy would. They pass a `clientIp` that reads `x-real-ip` to `TestApp.layer`, since a call without a socket has no address. One test leaves that out and gives `app.fetch` the socket peer, as `Bun.serve` does. It shows that six bookings from one peer with six different `x-real-ip` values still meet the limit.

## Migrations

`drizzle/scheduling` holds the migration that `brick db generate` wrote from the tables. `src/booking-app.ts` applies it with `migrateDatabase`, so the app, `bun run dev` and the tests all run against the real schema, with its foreign keys and indexes. After you change a table, write the next migration and commit it:

```sh
bunx brick db generate --name <what changed>
```

## Test

```sh
bun run test
```

The tests read the clock instead of fixing a date. `TestClock` starts at the real time, so each test moves it to 08:00 tomorrow and books for the day after, at times it derives from the clock. They move the clock to the reminder's time to check that the email goes out then and not before, past the first failures to check the retry, and by one minute to check that the rate limit's window ends.

## Check the layout

```sh
bun run lint
```

`brick lint` runs with the `recommended` and `layout` presets and reports no problems. `brick dev`, `brick lint` and `bun run test` write `_brick/services.gen.ts`, the manifest that imports every definition file. This example commits it, because the docs site loads the app without running the CLI first. `_brick/contract.ts` is generated too and is not committed.
