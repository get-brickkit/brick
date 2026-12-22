import * as Brick from "@brickkit/core";
import { Context, Effect } from "effect";

export class Actor extends Context.Service<Actor, { readonly id: string }>()(
  "notes/Actor",
) {}

// Demo tokens. A real app checks a session or a signed token.
export const users = new Map([
  ["alice-token", "alice"],
  ["bob-token", "bob"],
]);

export const Authenticated = Brick.Middleware({
  provides: Actor,
  // Read the token from the authorization header and look it up in users.
  // Fail with Brick.Unauthorized when there is no such user.
  resolve: () => Effect.succeed({ id: "nobody" }),
  identity: (actor) => ({ id: actor.id }),
});
