import { defineListener } from "@brickkit/core";
import { Effect } from "effect";
import { todosService } from "../todos.service";

// Runs after the transaction that completed the todo commits.
export const logCompleted = defineListener({
  name: "log-completed",
  on: todosService.events.completed,
  run: ({ payload }) => Effect.log(`Completed: ${payload.title}`),
});
