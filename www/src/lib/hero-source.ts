// The service the home page shows in its hero window.
export const usersSource = `
import { defineService, NotFound } from "@brickkit/core";
import { Effect, Schema } from "effect";

const users = new Map([["usr_42", { id: "usr_42", name: "Ada" }]]);
export const usersService = defineService("users");

export const getUser = usersService.action({
  name: "getUser",
  input: Schema.Struct({ id: Schema.String }),
  execute: ({ input }) => {
    const user = users.get(input.id);
    return user
      ? Effect.succeed(user)
      : Effect.fail(new NotFound({ message: "User not found" }));
  },
});
`;
