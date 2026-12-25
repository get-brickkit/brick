import * as Brick from "@brickkit/core";
import { Context, Effect } from "effect";

export class Actor extends Context.Service<
  Actor,
  { readonly customerId: string }
>()("billing/Actor") {}

const demoTokens = new Map([
  ["ada-token", "cus_ada"],
  ["grace-token", "cus_grace"],
]);

export const Authenticated = Brick.Middleware({
  provides: Actor,
  resolve: ({ request }) => {
    const header = request.headers.get("authorization") ?? "";
    const customerId = header.startsWith("Bearer ")
      ? demoTokens.get(header.slice(7))
      : undefined;
    return customerId
      ? Effect.succeed({ customerId })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in first" }));
  },
  identity: (actor) => ({ id: actor.customerId }),
});
