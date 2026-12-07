import { count } from "drizzle-orm";
import { Schema } from "effect";
import { todos } from "../resources/todo/todos.table";
import { todosService } from "../todos.service";

export const getSummary = todosService.action({
  name: "getSummary",
  public: true,
  method: "GET",
  description: "How many todos are open and how many are done.",
  input: Schema.Struct({}),
  rateLimit: [{ per: "ip", max: 60, windowMs: 60_000 }],
  output: Schema.Struct({ open: Schema.Number, done: Schema.Number }),
  execute: function* ({ ctx }) {
    const rows = yield* ctx.db
      .select({ done: todos.done, total: count() })
      .from(todos)
      .groupBy(todos.done);
    return {
      open: rows.find((row) => !row.done)?.total ?? 0,
      done: rows.find((row) => row.done)?.total ?? 0,
    };
  },
});
