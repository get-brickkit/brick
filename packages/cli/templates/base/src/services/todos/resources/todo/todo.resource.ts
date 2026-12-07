import { crud } from "@brickkit/core";
import { Schema } from "effect";
import { todosService } from "../../todos.service";
import { todos } from "./todos.table";

export const todo = todosService.resource({ name: "todo", table: todos });

// The title is checked on create and update: not empty, 200 characters at most.
const Title = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
);

// `crud` adds list, get, create, update and delete to the resource.
// Each field opts in to what callers may do with it.
export const todoCrud = crud(todosService, {
  name: "todo",
  table: todos,
  // Anyone can create, edit and delete todos, with no limit on how often.
  // Put middleware on the service (sign-in) before you deploy.
  // shortcut: public and unlimited writes, until you add auth and a rate limit.
  access: "public",
  fields: {
    id: { read: true },
    title: {
      read: true,
      create: true,
      update: true,
      filter: ["contains"],
      schema: Title,
    },
    done: { read: true, filter: ["eq"], sort: true },
    createdAt: { read: true, sort: true },
  },
});
