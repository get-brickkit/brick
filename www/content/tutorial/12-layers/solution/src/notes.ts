import * as Brick from "@brickkit/core";
import { Schema } from "effect";
import { Mailer } from "./mailer";

export const notesService = Brick.Service("notes", { uses: [Mailer] });

export const share = notesService.action({
  name: "share",
  public: true,
  input: Schema.Struct({ title: Schema.String, email: Schema.String }),
  execute: function* ({ input }) {
    const mailer = yield* Mailer;
    yield* mailer.send(
      input.email,
      `A note was shared with you: ${input.title}`,
    );
    return { sharedWith: input.email };
  },
});
