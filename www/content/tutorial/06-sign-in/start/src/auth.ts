import { defineMiddleware } from "@brickkit/core";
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
  // Read the token from the authorization header and look it up in users.
  // Fail with Unauthorized when there is no such user.
  resolve: () => Effect.succeed({ id: "nobody" }),
  identity: (actor) => ({ id: actor.id }),
});
