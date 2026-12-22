import * as Brick from "@brickkit/core";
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
export const todoCrud = Brick.crud(todosService, {
  name: "todo",
  table: todos,
  // Anyone can create, edit and delete todos, 60 calls a minute per IP for each operation.
  // shortcut: public writes, until you put sign-in middleware on the service before you deploy.
  access: "public",
  rateLimit: [{ per: "ip", max: 60, windowMs: 60_000 }],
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
