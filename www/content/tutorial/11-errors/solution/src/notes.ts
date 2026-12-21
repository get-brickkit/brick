import { defineService } from "@brickkit/core";
import { Schema } from "effect";

export const notesService = defineService("notes");

class TooManyPinned extends Schema.TaggedError<TooManyPinned>()(
  "TooManyPinned",
  { message: Schema.String, limit: Schema.Number },
  { httpApiStatus: 409 },
) {}

const limit = 3;
const pinned = new Set<string>();

export const pin = notesService.action({
  name: "pin",
  public: true,
  input: Schema.Struct({ id: Schema.String }),
  errors: [TooManyPinned],
  execute: function* ({ input }) {
    if (!pinned.has(input.id) && pinned.size >= limit)
      return yield* new TooManyPinned({ message: "Unpin a note first", limit });
    pinned.add(input.id);
    return { pinned: [...pinned] };
  },
});
