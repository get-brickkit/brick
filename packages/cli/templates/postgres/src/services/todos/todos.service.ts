import { defineDatabase, defineService } from "@brickkit/core";
import { databaseUrl } from "../../secrets";
import { todos } from "./resources/todo/todos.table";
import { outbox } from "./tables/outbox.table";
import { todoEvents } from "./todos.events";

export const database = defineDatabase({
  name: "main",
  postgres: databaseUrl.require(),
  tables: { todos, outbox },
});

export const todosService = defineService("todos", {
  database,
  events: todoEvents,
});
