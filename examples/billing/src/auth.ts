import { defineMiddleware, Unauthorized } from "@brickkit/core";
import { Context, Effect } from "effect";

export class Actor extends Context.Service<
  Actor,
  { readonly customerId: string }
>()("billing/Actor") {}

const demoTokens: Record<string, string> = {
  "ada-token": "cus_ada",
  "grace-token": "cus_grace",
};

export const Authenticated = defineMiddleware({
  provides: Actor,
  resolve: ({ request }) => {
    const token = request.headers.get("authorization")?.replace("Bearer ", "");
    const customerId = token ? demoTokens[token] : undefined;
    return customerId
      ? Effect.succeed({ customerId })
      : Effect.fail(new Unauthorized({ message: "Sign in first" }));
  },
  identity: (actor) => ({ id: actor.customerId }),
});
