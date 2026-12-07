# Booking example

A small scheduling backend, a minimal cal.com, built on `@brickkit/core`. A host offers event types, a guest books a slot, and a durable workflow reminds the guest 24 hours before the start.

Each host is open 09:00 to 17:00 UTC, and an event type's slots follow its duration from 09:00.

## What it shows

| Part                                                                                                    | What it shows                                                                                                                      | Docs                                                                                                                       |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| [`host.resource.ts`](src/services/scheduling/resources/host/host.resource.ts), `event-type.resource.ts` | `crud()` over two tables, with a Schema on `durationMinutes`                                                                       | [Resources and CRUD](https://www.brickkit.dev/docs/resources-and-crud)                                                     |
| [`book.action.ts`](src/services/scheduling/actions/book.action.ts)                                      | Checks the slot, fails with the typed `SlotTaken` error (409), inserts the booking and records `bookingCreated` in one transaction | [Errors](https://www.brickkit.dev/docs/errors), [Events and listeners](https://www.brickkit.dev/docs/events-and-listeners) |
| [`availability.action.ts`](src/services/scheduling/actions/availability.action.ts)                      | A `GET` action that lists the free slots of a day                                                                                  | [Services and actions](https://www.brickkit.dev/docs/services-and-actions)                                                 |
| [`cancel.action.ts`](src/services/scheduling/actions/cancel.action.ts)                                  | Cancels a booking and records `bookingCancelled`                                                                                   | [Events and listeners](https://www.brickkit.dev/docs/events-and-listeners)                                                 |
| [`send-reminder.listener.ts`](src/services/scheduling/listeners/send-reminder.listener.ts)              | A workflow listener: a durable sleep until 24 hours before the start, then an activity that sends the reminder                     | [Workflows](https://www.brickkit.dev/docs/workflows)                                                                       |
| [`audit-cancellation.listener.ts`](src/services/scheduling/listeners/audit-cancellation.listener.ts)    | A listener that writes an audit line, keyed by `deliveryId` so a redelivery writes nothing twice                                   | [Events and listeners](https://www.brickkit.dev/docs/events-and-listeners)                                                 |
| [`email.ts`](src/email.ts), [`booking-app.ts`](src/booking-app.ts)                                      | `Email` is a `Context.Service` that the app's layer provides: the console in production, a recorder in tests                       | [Layers and dependencies](https://www.brickkit.dev/docs/layers-and-dependencies)                                           |
| `rateLimit` on `book`                                                                                   | At most 5 bookings a minute per client address, counted in an in-memory storage                                                    | [Rate limits](https://www.brickkit.dev/docs/rate-limits)                                                                   |
| [`brick.config.ts`](brick.config.ts), [`src/services`](src/services)                                    | The `layout` lint preset: one folder per service, one definition per file                                                          | [Project structure](https://www.brickkit.dev/docs/project-structure), [Lint](https://www.brickkit.dev/docs/cli/lint)       |
| [`test/booking.test.ts`](test/booking.test.ts)                                                          | HTTP tests on `TestApp`, with a `TestClock` that fires the reminder and ends the rate limit's window                               | [Testing](https://www.brickkit.dev/docs/testing)                                                                           |

## Run

```sh
bun install
bun run dev
```

The server listens on port 4100 and stores its data in `.data/booking.sqlite`. Open [`src/services/scheduling`](src/services/scheduling) to follow a request from its route to its file.

## Try it

Create a host and an event type of 30 minutes:

```sh
curl -s localhost:4100/api/scheduling/host -H 'content-type: application/json' \
  -d '{"name":"Ada","email":"ada@example.com"}'
curl -s localhost:4100/api/scheduling/event-type -H 'content-type: application/json' \
  -d '{"hostId":"<host id>","title":"Intro call","durationMinutes":30}'
```

List the free slots of a day, then book one:

```sh
curl -s 'localhost:4100/api/scheduling/availability?eventTypeId=<event type id>&day=2030-03-05'
curl -s localhost:4100/api/scheduling/book -H 'content-type: application/json' \
  -d '{"eventTypeId":"<event type id>","startsAt":"2030-03-05T10:00:00Z","guestEmail":"guest@example.com"}'
```

Book the same slot again. The answer is the documented error JSON, with status 409:

```json
{
  "name": "ActionExecutionError",
  "code": "SLOT_TAKEN",
  "message": "That slot is already booked",
  "status": 409,
  "details": { "startsAt": "2030-03-05T10:00:00.000Z" },
  "requestId": "req_157109f8-5d55-4fe1-ab79-735f2dda4331"
}
```

The slot is gone from `availability`. Cancel the booking with `curl -s localhost:4100/api/scheduling/cancel -H 'content-type: application/json' -d '{"id":"<booking id>"}'`, and the slot comes back.

The reminder goes out through the `Email` service. The development server logs it as `Email to guest@example.com: Reminder: Intro call at …` 24 hours before the start. A booking made less than 24 hours ahead gets its reminder at once. A cancelled booking gets none: the workflow checks the booking when it wakes.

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

The limit counts in `memory()` storage, which fits one process. Use `redis()` when several processes serve the app. [`booking-app.ts`](src/booking-app.ts) reads the address from `x-real-ip`, which is right behind a proxy that sets it and wrong for an app that clients reach directly: change `clientIp` to match your deployment.

## Test

```sh
bun run test
```

The tests set the `TestClock` to a fixed Monday and book for the next morning. They move the clock to the reminder's time to check that the email goes out then and not before, and by one minute to check that the rate limit's window ends.

## Check the layout

```sh
bun run lint
```

`brick lint` runs with the `recommended` and `layout` presets and reports no problems. `brick dev`, `brick lint` and `bun run test` write `generated/services.gen.ts`, the manifest that imports every definition file. This example commits it, because the docs site loads the app without running the CLI first.
