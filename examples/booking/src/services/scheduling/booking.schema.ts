import { Schema } from "effect";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const GuestEmail = Schema.String.check(Schema.isPattern(EMAIL));

/** A calendar day as `YYYY-MM-DD`, read as a UTC day. */
export const CalendarDay = Schema.String.check(
  Schema.isPattern(DAY_PATTERN),
  Schema.makeFilter((day) => {
    const midnight = Date.parse(`${day}T00:00:00Z`);
    return (
      (Number.isFinite(midnight) &&
        new Date(midnight).toISOString().startsWith(day)) ||
      "Expected a real calendar day"
    );
  }),
);

export const Booking = Schema.Struct({
  id: Schema.String,
  hostId: Schema.String,
  eventTypeId: Schema.String,
  guestEmail: Schema.String,
  startsAt: Schema.Date,
  endsAt: Schema.Date,
  status: Schema.Literals(["confirmed", "cancelled"]),
});
