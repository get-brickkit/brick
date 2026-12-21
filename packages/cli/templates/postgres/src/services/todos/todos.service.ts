import * as Brick from "@brickkit/core";
import { databaseUrl } from "../../secrets";
import { todos } from "./resources/todo/todos.table";
import { outbox } from "./tables/outbox.table";
import { todoEvents } from "./todos.events";

export const database = Brick.Database("main", {
  postgres: databaseUrl.require(),
  tables: { todos, outbox },
});

export const todosService = Brick.Service("todos", {
  database,
  events: todoEvents,
});
