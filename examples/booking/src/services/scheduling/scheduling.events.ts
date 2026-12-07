import { defineEvents } from "@brickkit/core";
import { Schema } from "effect";

const BookingEvent = Schema.Struct({
  bookingId: Schema.String,
  startsAt: Schema.String,
});

export const events = defineEvents("scheduling", {
  bookingCreated: BookingEvent,
  bookingCancelled: BookingEvent,
});
