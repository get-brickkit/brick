import { defineMiddleware, Unauthorized } from "@brickkit/core";
import { Context, Effect } from "effect";

export class Actor extends Context.Service<Actor, { readonly id: string }>()(
  "notes/Actor",
) {}

// Demo tokens. A real app checks a session or a signed token.
export const users: Record<string, string> = {
  "alice-token": "alice",
  "bob-token": "bob",
};

export const Authenticated = defineMiddleware({
  provides: Actor,
  resolve: ({ request }) => {
    const token = request.headers.get("authorization")?.replace("Bearer ", "");
    const id = token ? users[token] : undefined;
    return id
      ? Effect.succeed({ id })
      : Effect.fail(new Unauthorized({ message: "Sign in first" }));
  },
  identity: (actor) => ({ id: actor.id }),
});
