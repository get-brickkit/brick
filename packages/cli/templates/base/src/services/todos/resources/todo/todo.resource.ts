import { crud } from "@brickkit/core";
import { todosService } from "../../todos.service";
import { todos } from "./todos.table";

export const todo = todosService.resource({ name: "todo", table: todos });

// `crud` adds list, get, create, update and delete to the resource.
// Each field opts in to what callers may do with it.
export const todoCrud = crud(todosService, {
  name: "todo",
  table: todos,
  access: "public",
  fields: {
    id: { read: true },
    title: { read: true, create: true, update: true, filter: ["contains"] },
    done: { read: true, filter: ["eq"], sort: true },
    createdAt: { read: true, sort: true },
  },
});
