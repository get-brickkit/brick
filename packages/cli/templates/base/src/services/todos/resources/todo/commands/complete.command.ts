import { Schema } from "effect";
import { todo } from "../todo.resource";

class AlreadyCompleted extends Schema.TaggedError<AlreadyCompleted>()(
  "AlreadyCompleted",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

// A command decides with a pure function. Brick loads the row, writes the
// change and records the event in one transaction.
export const complete = todo.command("complete", {
  access: "public",
  rateLimit: [{ per: "ip", max: 60, windowMs: 60_000 }],
  input: Schema.Struct({}),
  output: Schema.Struct({ id: Schema.String, done: Schema.Boolean }),
  errors: [AlreadyCompleted],
  decide: (row) =>
    row.done
      ? new AlreadyCompleted({ message: "Already completed" })
      : {
          set: { done: true },
          emit: { completed: { id: row.id, title: row.title } },
        },
});
