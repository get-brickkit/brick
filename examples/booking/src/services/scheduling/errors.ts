import { Schema } from "effect";

export class SlotTaken extends Schema.TaggedError<SlotTaken>()(
  "SlotTaken",
  { message: Schema.String, startsAt: Schema.String },
  { httpApiStatus: 409 },
) {}

export class ReminderFailed extends Schema.TaggedError<ReminderFailed>()(
  "ReminderFailed",
  { message: Schema.String },
) {}
