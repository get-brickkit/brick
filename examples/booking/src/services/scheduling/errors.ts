import { Schema } from "effect";

export class SlotTaken extends Schema.TaggedError<SlotTaken>()(
  "SlotTaken",
  { message: Schema.String, startsAt: Schema.String },
  { httpApiStatus: 409 },
) {}
