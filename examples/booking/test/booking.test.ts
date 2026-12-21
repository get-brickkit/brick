import "../_brick/services.gen";
import { describe, expect, it } from "bun:test";
import type * as Brick from "@brickkit/core";
import { TestApp } from "@brickkit/core/testing";
import { Clock, type Context, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { bookingApp } from "../src/booking-app";
import { Email, EmailUnavailable, type Message } from "../src/email";
import { adminKey } from "../src/secrets";
import { book } from "../src/services/scheduling/actions/book.action";
import { cancel } from "../src/services/scheduling/actions/cancel.action";
import { database } from "../src/services/scheduling/scheduling.service";
import { DAY, startOfDay } from "../src/services/scheduling/slots";
import { auditLines } from "../src/services/scheduling/tables/audit-line.table";
import { bookings } from "../src/services/scheduling/tables/booking.table";

const HOUR = 60 * 60_000;

const client = (
  fetch: TestApp["Service"]["fetch"],
  extraHeaders: Record<string, string> = {},
) => {
  const send = (method: string, path: string, body?: unknown) =>
    Effect.promise(async () => {
      const response = await fetch(`/api/scheduling${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          "x-real-ip": "203.0.113.7",
          ...extraHeaders,
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      return {
        status: response.status,
        headers: response.headers,
        body: await response.json(),
      };
    });
  return {
    get: (path: string) => send("GET", path),
    post: (path: string, body: unknown) => send("POST", path, body),
    patch: (path: string, body: unknown) => send("PATCH", path, body),
  };
};

interface Tools {
  /** Midnight, UTC, of the day after tomorrow, which the tests book on. */
  readonly bookingDay: number;
  readonly at: (hour: number) => Date;
  readonly sent: Message[];
  /** The next `count` emails fail as unavailable. */
  readonly failEmails: (count: number) => Effect.Effect<void>;
  /** A guest, with no key. */
  readonly api: ReturnType<typeof client>;
  /** The host's staff, with the admin key. */
  readonly admin: ReturnType<typeof client>;
  readonly fetch: TestApp["Service"]["fetch"];
  /** Ada, with a one-hour "Intro call" that she offers. */
  readonly introCall: Effect.Effect<{
    id: string;
    hostId: string;
    title: string;
  }>;
  readonly deliver: Effect.Effect<void>;
  /** The URL of a real server on the app, for a test that needs a socket peer. */
  readonly serverUrl: () => string;
}

type Needs = TestApp | Context.Service.Identifier<typeof database.Database>;

/** The tests stand in for a proxy that sets `x-real-ip`. The app itself counts by the socket peer. */
const proxyHeader: Brick.ClientIp = ({ request }) =>
  request.headers.get("x-real-ip") ?? undefined;

const session = <E>(
  test: (tools: Tools) => Effect.Effect<void, E, Needs>,
  { behindProxy = true }: { behindProxy?: boolean } = {},
) => {
  const sent: Message[] = [];
  let outages = 0;
  const recorder = Layer.succeed(Email)({
    send: (message) =>
      Effect.suspend(() =>
        outages > 0
          ? Effect.fail(new EmailUnavailable({ message: "Mail is down" })).pipe(
              Effect.ensuring(Effect.sync(() => void outages--)),
            )
          : Effect.sync(() => void sent.push(message)),
      ),
  });
  const options = bookingApp(recorder);
  return Effect.runPromise(
    Effect.gen(function* () {
      const { app, fetch } = yield* TestApp;
      // The test clock starts at the real time. Move it forward to tomorrow 08:00.
      const tomorrow = startOfDay(yield* Clock.currentTimeMillis) + DAY;
      yield* TestClock.setTime(tomorrow + 8 * HOUR);
      const bookingDay = tomorrow + DAY;
      const admin = client(fetch, { "x-admin-key": adminKey.require() });
      const introCall = Effect.gen(function* () {
        const ada = yield* admin.post("/host", {
          name: "Ada",
          email: "ada@example.com",
        });
        const intro = yield* admin.post("/event-type", {
          hostId: ada.body.id,
          title: "Intro call",
          durationMinutes: 60,
        });
        return intro.body;
      });
      yield* test({
        introCall,
        bookingDay,
        at: (hour) => new Date(bookingDay + hour * HOUR),
        sent,
        failEmails: (count) => Effect.sync(() => void (outages = count)),
        api: client(fetch),
        admin,
        fetch,
        deliver: Effect.gen(function* () {
          const events =
            app.events ?? (yield* Effect.die("The app delivers no events"));
          yield* Effect.promise(() => events.drain());
        }),
        serverUrl: () => `http://localhost:${app.listen(0).port}`,
      });
    }).pipe(
      Effect.provide(
        TestApp.layer({
          ...options,
          ...(behindProxy && { clientIp: proxyHeader }),
          events: { ...options.events, dispatch: { timer: false } },
        }),
      ),
    ),
  );
};

const reserve = (eventTypeId: string, startsAt: Date) =>
  book.run({ eventTypeId, startsAt, guestEmail: "guest@example.com" });

const bookRequest = (eventTypeId: string, startsAt: Date) => ({
  eventTypeId,
  startsAt: startsAt.toISOString(),
  guestEmail: "guest@example.com",
});

const dayOf = (midnight: number) =>
  new Date(midnight).toISOString().slice(0, 10);

describe("hosts and event types", () => {
  it("refuses a write without the admin key", () =>
    session(({ introCall, api }) =>
      Effect.gen(function* () {
        const created = yield* api.post("/host", {
          name: "Mallory",
          email: "mallory@example.com",
        });
        expect(created.status).toBe(401);
        expect(created.body).toMatchObject({ code: "UNAUTHORIZED" });

        const { hostId, id } = yield* introCall;
        const renamed = yield* api.patch(`/event-type/${id}`, {
          data: { durationMinutes: 5 },
        });
        expect(renamed.status).toBe(401);
        const stolen = yield* api.post("/event-type", {
          hostId,
          title: "Free consulting",
          durationMinutes: 60,
        });
        expect(stolen.status).toBe(401);
      }),
    ));

  it("refuses a write with the wrong admin key", () =>
    session(({ introCall, fetch }) =>
      Effect.gen(function* () {
        const { hostId } = yield* introCall;
        const impostor = client(fetch, { "x-admin-key": "guess" });
        const response = yield* impostor.post("/event-type", {
          hostId,
          title: "Free consulting",
          durationMinutes: 60,
        });
        expect(response.status).toBe(401);
      }),
    ));

  it("lets a guest list event types, and never shows a host's email", () =>
    session(({ introCall, api }) =>
      Effect.gen(function* () {
        const { hostId } = yield* introCall;
        const hosts = yield* api.post("/host/query", {});
        expect(hosts.status).toBe(200);
        expect(hosts.body.items).toEqual([{ id: hostId, name: "Ada" }]);
        const eventTypes = yield* api.post("/event-type/query", {});
        expect(eventTypes.body.items).toMatchObject([{ title: "Intro call" }]);
      }),
    ));

  it("lets the admin key write, and refuses an event type for a missing host", () =>
    session(({ admin }) =>
      Effect.gen(function* () {
        const created = yield* admin.post("/host", {
          name: "Grace",
          email: "grace@example.com",
        });
        expect(created.status).toBe(200);
        const orphan = yield* admin.post("/event-type", {
          hostId: "nobody",
          title: "Ghost call",
          durationMinutes: 30,
        });
        expect(orphan.status).toBe(404);
      }),
    ));
});

describe("booking a slot", () => {
  it("stores the booking and answers with it", () =>
    session(({ introCall, at, api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const response = yield* api.post("/book", bookRequest(id, at(10)));
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          eventTypeId: id,
          guestEmail: "guest@example.com",
          startsAt: at(10).toISOString(),
          endsAt: at(11).toISOString(),
          status: "confirmed",
        });
      }),
    ));

  it("answers 409 SLOT_TAKEN when the slot is already booked", () =>
    session(({ introCall, at, api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        yield* api.post("/book", bookRequest(id, at(10)));
        const again = yield* api.post("/book", bookRequest(id, at(10)));
        expect(again.status).toBe(409);
        expect(again.body).toMatchObject({
          name: "ActionExecutionError",
          code: "SLOT_TAKEN",
          message: "That slot is already booked",
          status: 409,
          details: { startsAt: at(10).toISOString() },
        });
      }),
    ));

  it("answers 409 SLOT_TAKEN when the database refuses a double booking the overlap check missed", () =>
    session(({ introCall, at, api }) =>
      Effect.gen(function* () {
        const { id, hostId } = yield* introCall;
        const db = yield* database.Database;
        // A confirmed row that starts at the slot but has no length: no range check sees it, the unique index does.
        yield* db.insert(bookings).values({
          id: "stray",
          hostId,
          eventTypeId: id,
          guestEmail: "other@example.com",
          startsAt: at(10),
          endsAt: at(10),
          status: "confirmed",
        });
        const response = yield* api.post("/book", bookRequest(id, at(10)));
        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({ code: "SLOT_TAKEN" });
      }),
    ));

  it("refuses a time that is not one of the host's slots", () =>
    session(({ introCall, at, api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const response = yield* api.post("/book", bookRequest(id, at(20)));
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ code: "BAD_REQUEST" });
      }),
    ));

  it("refuses a time more than 90 days ahead", () =>
    session(({ introCall, bookingDay, api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const farAway = new Date(startOfDay(bookingDay + 91 * DAY) + 10 * HOUR);
        const response = yield* api.post("/book", bookRequest(id, farAway));
        expect(response.status).toBe(400);
      }),
    ));

  it("refuses a guest address that is not an email", () =>
    session(({ introCall, at, api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const response = yield* api.post("/book", {
          ...bookRequest(id, at(10)),
          guestEmail: "not an email",
        });
        expect(response.status).toBe(400);
      }),
    ));
});

describe("availability", () => {
  it("lists the free slots of a day and leaves out a booked one", () =>
    session(({ introCall, at, bookingDay, api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const query = `/availability?eventTypeId=${id}&day=${dayOf(bookingDay)}`;
        const before = yield* api.get(query);
        expect(before.body).toMatchObject({
          slots: [9, 10, 11, 12, 13, 14, 15, 16].map((hour) =>
            at(hour).toISOString(),
          ),
        });
        yield* reserve(id, at(10));
        const after = yield* api.get(query);
        expect(after.body).toMatchObject({
          slots: [9, 11, 12, 13, 14, 15, 16].map((hour) =>
            at(hour).toISOString(),
          ),
        });
      }),
    ));

  it("leaves out nothing for a booking on another day", () =>
    session(({ introCall, at, bookingDay, api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        yield* reserve(id, at(10));
        const nextDay = yield* api.get(
          `/availability?eventTypeId=${id}&day=${dayOf(bookingDay + DAY)}`,
        );
        expect(nextDay.body.slots).toHaveLength(8);
      }),
    ));

  it("offers the slot again once its booking is cancelled", () =>
    session(({ introCall, at, bookingDay, api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const booking = yield* reserve(id, at(10));
        yield* cancel.run({ id: booking.id });
        const response = yield* api.get(
          `/availability?eventTypeId=${id}&day=${dayOf(bookingDay)}`,
        );
        expect(response.body).toMatchObject({
          slots: expect.arrayContaining([at(10).toISOString()]),
        });
      }),
    ));

  for (const day of [
    "2030-03-05T00:00:00Z",
    "2030-03-05T23:00:00-05:00",
    "2030-3-5",
    "2030-02-30",
    "tomorrow",
  ])
    it(`rejects the day ${day}, which is not YYYY-MM-DD`, () =>
      session(({ introCall, api }) =>
        Effect.gen(function* () {
          const { id } = yield* introCall;
          const response = yield* api.get(
            `/availability?eventTypeId=${id}&day=${encodeURIComponent(day)}`,
          );
          expect(response.status).toBe(400);
        }),
      ));
});

describe("the reminder", () => {
  it("is sent 24 hours before the booking starts, and not before", () =>
    session(({ introCall, at, sent, deliver }) =>
      Effect.gen(function* () {
        const { id, title } = yield* introCall;
        yield* reserve(id, at(10));
        yield* deliver;

        // The booking is made at 08:00 the day before tomorrow, so the reminder is due at 10:00 that day.
        yield* TestClock.adjust("119 minutes");
        expect(sent).toEqual([]);
        yield* TestClock.adjust("2 minutes");
        expect(sent).toEqual([
          {
            to: "guest@example.com",
            subject: `Reminder: ${title} at ${at(10).toISOString()}`,
          },
        ]);
      }),
    ));

  it("is not late when the event is delivered late", () =>
    session(({ introCall, at, sent, deliver }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        yield* reserve(id, at(10));
        yield* TestClock.adjust("1 hour");
        yield* deliver;

        yield* TestClock.adjust("59 minutes");
        expect(sent).toEqual([]);
        yield* TestClock.adjust("2 minutes");
        expect(sent).toHaveLength(1);
      }),
    ));

  it("is sent again after the mail service fails for a moment", () =>
    session(({ introCall, at, sent, failEmails, deliver }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        yield* reserve(id, at(10));
        yield* failEmails(2);
        yield* deliver;

        yield* TestClock.adjust("2 hours");
        expect(sent).toEqual([]);
        yield* TestClock.adjust("3 seconds");
        expect(sent).toHaveLength(1);
      }),
    ));

  it("is not sent for a cancelled booking", () =>
    session(({ introCall, at, sent, api, deliver }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const booking = yield* reserve(id, at(10));
        yield* deliver;

        const cancelled = yield* api.post("/cancel", { id: booking.id });
        expect(cancelled.body).toMatchObject({ status: "cancelled" });
        yield* deliver;

        yield* TestClock.adjust("3 hours");
        expect(sent).toEqual([]);
      }),
    ));
});

describe("cancelling", () => {
  it("writes an audit line for the cancellation", () =>
    session(({ introCall, at, api, deliver }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const booking = yield* reserve(id, at(10));
        yield* api.post("/cancel", { id: booking.id });
        yield* deliver;

        const db = yield* database.Database;
        const lines = yield* db.select().from(auditLines);
        expect(lines.map((row) => row.line)).toEqual([
          `Booking ${booking.id} for ${at(10).toISOString()} was cancelled`,
        ]);
      }),
    ));

  it("answers 409 for a booking that is already cancelled", () =>
    session(({ introCall, at, api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const booking = yield* reserve(id, at(10));
        yield* api.post("/cancel", { id: booking.id });
        const again = yield* api.post("/cancel", { id: booking.id });
        expect(again.status).toBe(409);
        expect(again.body).toMatchObject({ code: "CONFLICT" });
      }),
    ));

  it("cancels once when two calls race, and records one event", () =>
    session(({ introCall, at, api, deliver }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const booking = yield* reserve(id, at(10));
        const results = yield* Effect.all(
          [
            api.post("/cancel", { id: booking.id }),
            api.post("/cancel", { id: booking.id }),
          ],
          { concurrency: "unbounded" },
        );
        expect(results.map((result) => result.status).sort()).toEqual([
          200, 409,
        ]);
        yield* deliver;

        const db = yield* database.Database;
        expect(yield* db.select().from(auditLines)).toHaveLength(1);
      }),
    ));

  it("answers 404 for a booking that does not exist", () =>
    session(({ api }) =>
      Effect.gen(function* () {
        const response = yield* api.post("/cancel", { id: "missing" });
        expect(response.status).toBe(404);
      }),
    ));
});

describe("the rate limit on booking", () => {
  it("refuses the sixth booking in a minute, and allows one after the window", () =>
    session(({ introCall, at, api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        for (const hour of [9, 10, 11, 12, 13]) {
          const response = yield* api.post("/book", bookRequest(id, at(hour)));
          expect(response.status).toBe(200);
        }

        const refused = yield* api.post("/book", bookRequest(id, at(14)));
        expect(refused.status).toBe(429);
        expect(refused.headers.get("retry-after")).toBe("60");
        expect(refused.body).toMatchObject({
          code: "RATE_LIMITED",
          status: 429,
          details: { retryAfterSeconds: 60 },
        });

        yield* TestClock.adjust("1 minute");
        const allowed = yield* api.post("/book", bookRequest(id, at(14)));
        expect(allowed.status).toBe(200);
      }),
    ));

  it("counts by the socket peer, so a client cannot dodge it with x-real-ip", () =>
    session(
      ({ introCall, at, serverUrl }) =>
        Effect.gen(function* () {
          const { id } = yield* introCall;
          const url = serverUrl();
          const statuses: number[] = [];
          for (const [index, hour] of [9, 10, 11, 12, 13, 14].entries()) {
            const response = yield* Effect.promise(() =>
              fetch(`${url}/api/scheduling/book`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-real-ip": `203.0.113.${index + 1}`,
                },
                body: JSON.stringify(bookRequest(id, at(hour))),
              }),
            );
            statuses.push(response.status);
          }
          expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
        }),
      { behindProxy: false },
    ));
});
