import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";

export const notesService = Brick.Service("notes");

export const share = notesService.action({
  name: "share",
  public: true,
  input: Schema.Struct({ title: Schema.String, email: Schema.String }),
  // Read Mailer with yield* and send the mail before answering.
  execute: ({ input }) => Effect.succeed({ sharedWith: input.email }),
});
