import { Schema } from "effect";

export const Booking = Schema.Struct({
  id: Schema.String,
  hostId: Schema.String,
  eventTypeId: Schema.String,
  guestEmail: Schema.String,
  startsAt: Schema.Date,
  endsAt: Schema.Date,
  status: Schema.Literals(["confirmed", "cancelled"]),
});
