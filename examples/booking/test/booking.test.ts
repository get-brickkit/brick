import "../generated/services.gen";
import { describe, expect, it } from "bun:test";
import { TestApp } from "@brickkit/core/testing";
import { type Context, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { bookingApp } from "../src/booking-app";
import { Email, type Message } from "../src/email";
import { book } from "../src/services/scheduling/actions/book.action";
import { cancel } from "../src/services/scheduling/actions/cancel.action";
import { eventType } from "../src/services/scheduling/resources/event-type/event-type.resource";
import { host } from "../src/services/scheduling/resources/host/host.resource";
import { database } from "../src/services/scheduling/scheduling.service";
import { auditLines } from "../src/services/scheduling/tables/audit-line.table";

/** The test clock starts here, a Monday morning, so every time below is fixed. */
const NOW = Date.parse("2025-01-06T08:00:00Z");
const at = (hour: number) => new Date(Date.UTC(2025, 0, 7, hour));

const reply = async (response: Response) => ({
  status: response.status,
  headers: response.headers,
  body: await response.json(),
});

const client = (fetch: TestApp["Service"]["fetch"]) => {
  const headers = {
    "content-type": "application/json",
    "x-real-ip": "203.0.113.7",
  };
  return {
    get: (path: string) =>
      Effect.promise(async () =>
        reply(await fetch(`/api/scheduling${path}`, { headers })),
      ),
    post: (path: string, body: unknown) =>
      Effect.promise(async () =>
        reply(
          await fetch(`/api/scheduling${path}`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          }),
        ),
      ),
  };
};

interface Tools {
  readonly sent: Message[];
  readonly api: ReturnType<typeof client>;
  readonly deliver: Effect.Effect<unknown>;
}

type Needs = TestApp | Context.Service.Identifier<typeof database.Database>;

const session = (
  test: (tools: Tools) => Effect.Effect<void, unknown, Needs>,
) => {
  const sent: Message[] = [];
  const recorder = Layer.succeed(Email)({
    send: (message) => Effect.sync(() => void sent.push(message)),
  });
  const options = bookingApp(recorder);
  return Effect.runPromise(
    Effect.gen(function* () {
      const { app, fetch } = yield* TestApp;
      yield* TestClock.setTime(NOW);
      yield* test({
        sent,
        api: client(fetch),
        deliver: Effect.promise(async () => app.events?.drain()),
      });
    }).pipe(
      Effect.provide(
        TestApp.layer({
          ...options,
          events: { ...options.events, dispatch: { timer: false } },
        }),
      ),
    ),
  );
};

const introCall = Effect.gen(function* () {
  const ada = yield* host.create.run({ name: "Ada", email: "ada@example.com" });
  return yield* eventType.create.run({
    hostId: ada.id,
    title: "Intro call",
    durationMinutes: 60,
  });
});

const reserve = (eventTypeId: string, hour: number) =>
  book.run({
    eventTypeId,
    startsAt: at(hour),
    guestEmail: "guest@example.com",
  });

const bookRequest = (eventTypeId: string, hour: number) => ({
  eventTypeId,
  startsAt: at(hour).toISOString(),
  guestEmail: "guest@example.com",
});

describe("booking a slot", () => {
  it("stores the booking and answers with it", () =>
    session(({ api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const response = yield* api.post("/book", bookRequest(id, 10));
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          eventTypeId: id,
          guestEmail: "guest@example.com",
          startsAt: "2025-01-07T10:00:00.000Z",
          endsAt: "2025-01-07T11:00:00.000Z",
          status: "confirmed",
        });
      }),
    ));

  it("answers 409 SLOT_TAKEN when the slot is already booked", () =>
    session(({ api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        yield* api.post("/book", bookRequest(id, 10));
        const again = yield* api.post("/book", bookRequest(id, 10));
        expect(again.status).toBe(409);
        expect(again.body).toMatchObject({
          name: "ActionExecutionError",
          code: "SLOT_TAKEN",
          message: "That slot is already booked",
          status: 409,
          details: { startsAt: "2025-01-07T10:00:00.000Z" },
        });
      }),
    ));

  it("refuses a time that is not one of the host's slots", () =>
    session(({ api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const response = yield* api.post("/book", bookRequest(id, 20));
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ code: "BAD_REQUEST" });
      }),
    ));
});

describe("availability", () => {
  it("lists the free slots of a day and leaves out a booked one", () =>
    session(({ api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const query = `/availability?eventTypeId=${id}&day=2025-01-07`;
        const before = yield* api.get(query);
        expect(before.body).toMatchObject({
          slots: [9, 10, 11, 12, 13, 14, 15, 16].map((hour) =>
            at(hour).toISOString(),
          ),
        });
        yield* reserve(id, 10);
        const after = yield* api.get(query);
        expect(after.body).toMatchObject({
          slots: [9, 11, 12, 13, 14, 15, 16].map((hour) =>
            at(hour).toISOString(),
          ),
        });
      }),
    ));

  it("offers the slot again once its booking is cancelled", () =>
    session(({ api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const booking = yield* reserve(id, 10);
        yield* cancel.run({ id: booking.id });
        const response = yield* api.get(
          `/availability?eventTypeId=${id}&day=2025-01-07`,
        );
        expect(response.body).toMatchObject({
          slots: expect.arrayContaining([at(10).toISOString()]),
        });
      }),
    ));
});

describe("the reminder", () => {
  it("is sent 24 hours before the booking starts, and not before", () =>
    session(({ sent, deliver }) =>
      Effect.gen(function* () {
        const { id, title } = yield* introCall;
        yield* reserve(id, 10);
        yield* deliver;

        // The booking is made at 08:00 on the 6th, so the reminder is due at 10:00 the same day.
        yield* TestClock.adjust("119 minutes");
        expect(sent).toEqual([]);
        yield* TestClock.adjust("2 minutes");
        expect(sent).toEqual([
          {
            to: "guest@example.com",
            subject: `Reminder: ${title} at 2025-01-07T10:00:00.000Z`,
          },
        ]);
      }),
    ));

  it("is not sent for a cancelled booking", () =>
    session(({ sent, api, deliver }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const booking = yield* reserve(id, 10);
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
    session(({ api, deliver }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const booking = yield* reserve(id, 10);
        yield* api.post("/cancel", { id: booking.id });
        yield* deliver;

        const db = yield* database.Database;
        const lines = yield* db.select().from(auditLines);
        expect(lines.map((row) => row.line)).toEqual([
          `Booking ${booking.id} for 2025-01-07T10:00:00.000Z was cancelled`,
        ]);
      }),
    ));

  it("answers 409 for a booking that is already cancelled", () =>
    session(({ api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        const booking = yield* reserve(id, 10);
        yield* api.post("/cancel", { id: booking.id });
        const again = yield* api.post("/cancel", { id: booking.id });
        expect(again.status).toBe(409);
        expect(again.body).toMatchObject({ code: "CONFLICT" });
      }),
    ));
});

describe("the rate limit on booking", () => {
  it("refuses the sixth booking in a minute, and allows one after the window", () =>
    session(({ api }) =>
      Effect.gen(function* () {
        const { id } = yield* introCall;
        for (const hour of [9, 10, 11, 12, 13]) {
          const response = yield* api.post("/book", bookRequest(id, hour));
          expect(response.status).toBe(200);
        }

        const refused = yield* api.post("/book", bookRequest(id, 14));
        expect(refused.status).toBe(429);
        expect(refused.headers.get("retry-after")).toBe("60");
        expect(refused.body).toMatchObject({
          code: "RATE_LIMITED",
          status: 429,
          details: { retryAfterSeconds: 60 },
        });

        yield* TestClock.adjust("1 minute");
        const allowed = yield* api.post("/book", bookRequest(id, 14));
        expect(allowed.status).toBe(200);
      }),
    ));
});
