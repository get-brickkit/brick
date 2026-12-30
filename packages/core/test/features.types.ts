// Compile-time checks: `bun run typecheck` fails when an inference regresses.
import { Context, Effect, Schema } from "effect";
import * as Brick from "../src";
import { assert, type Equal } from "./type-assert";
import { hmacSignature, webhook } from "../../webhooks/src";

/** What a caller of `run` must provide. */
type Requirement<
  A extends { run(...args: any[]): Effect.Effect<any, any, any> },
> = Effect.Services<ReturnType<A["run"]>>;

class Actor extends Context.Service<Actor, { id: string }>()(
  "features/Actor",
) {}
const Authenticated = Brick.Middleware({
  provides: Actor,
  error: Brick.Unauthorized,
  resolve: () => Effect.succeed({ id: "u" }),
  identity: (actor) => ({ id: actor.id }),
});
const service = Brick.Service("typed", { middleware: [Authenticated] });

// The middleware's Actor is provided to a call, so a caller of run supplies it.
const plain = service.action({
  name: "plain",
  execute: () => Effect.succeed(1),
});
assert<Equal<Requirement<typeof plain>, Actor>>();

const limited = service.action({
  name: "limited",
  input: Schema.Struct({ email: Schema.String }),
  rateLimit: {
    per: ({ input }) => {
      assert<Equal<typeof input, { readonly email: string }>>();
      return input.email;
    },
    max: 1,
    windowMs: 1000,
  },
  execute: () => Effect.succeed(1),
});
// A rate limit counts in the storage of the service or the app: it is not part of the type.
assert<Equal<Requirement<typeof limited>, Actor>>();

// A tool and a plugin's action take what an action takes.
service.tool({
  name: "limitedTool",
  input: Schema.Struct({ email: Schema.String }),
  rateLimit: { per: ({ input }) => input.email, max: 1, windowMs: 1000 },
  audit: { record: ({ input }) => input.email },
  execute: () => Effect.succeed(1),
});
Brick.Plugin({
  name: "@typed/limited",
  service: ({ routes }) => {
    routes.action({
      name: "limited",
      path: "/limited",
      method: "POST",
      input: Schema.Struct({ email: Schema.String }),
      rateLimit: { per: ({ input }) => input.email, max: 1, windowMs: 1000 },
      audit: false,
      execute: () => Effect.succeed(1),
    });
  },
});

const hook = {
  name: "hook",
  verify: hmacSignature({ secret: "s", header: "x-signature" }),
  input: Schema.Struct({ id: Schema.String }),
  eventId: ({ input }: { input: { readonly id: string } }) =>
    Effect.succeed(input.id),
  execute: () => Effect.void,
} as const;
const remembered = webhook(service, hook);
// A webhook remembers the events it handled in that storage too: nor is it part of the type.
assert<Equal<Requirement<typeof remembered>, never>>();
const everything = webhook(service, { ...hook, replay: false });
assert<Equal<Requirement<typeof everything>, never>>();

const secret = Brick.Sensitive(Schema.String);
assert<Equal<typeof secret.Type, string>>();

// @ts-expect-error a promise is not a Response
export const late: Brick.EndpointDefinition["onRateLimited"] = async () =>
  new Response("late");
