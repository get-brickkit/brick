import { defineService } from "@brickkit/core";
import { Schema } from "effect";

export const notesService = defineService("notes");

// Declare TooManyPinned here: a Schema.TaggedError with the status 409.

const limit = 3;
const pinned = new Set<string>();

export const pin = notesService.action({
  name: "pin",
  public: true,
  input: Schema.Struct({ id: Schema.String }),
  execute: function* ({ input }) {
    // A throw answers 500 and hides its message. Fail with TooManyPinned instead.
    if (!pinned.has(input.id) && pinned.size >= limit)
      throw new Error(`No more than ${limit} pinned notes`);
    pinned.add(input.id);
    return { pinned: [...pinned] };
  },
});
