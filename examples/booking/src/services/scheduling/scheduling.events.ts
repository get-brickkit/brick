import { Schema } from "effect";

const BookingEvent = Schema.Struct({
  bookingId: Schema.String,
  startsAt: Schema.String,
});

export const schedulingEvents = {
  bookingCreated: BookingEvent,
  bookingCancelled: BookingEvent,
};
