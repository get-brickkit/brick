// Compile-time checks: `bun run typecheck` fails when an inference regresses.
import { Effect, Schema } from "effect";
import {
  KeyValueStorage,
  Sensitive,
  defineService,
  hmacSignature,
  type Action,
} from "../src";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};
type Requirement<A> = A extends Action<any, any, any, any, infer R> ? R : never;

const service = defineService("typed", {
  identity: () => Effect.succeed({ id: "u" }),
});

const plain = service.action({
  name: "plain",
  execute: () => Effect.succeed(1),
});
assert<Equal<Requirement<typeof plain>, never>>();

const limited = service.action({
  name: "limited",
  input: Schema.Struct({ email: Schema.String }),
  rateLimit: {
    per: ({ input, ctx }) => {
      assert<Equal<typeof input, { readonly email: string }>>();
      assert<Equal<typeof ctx.user, { id: string } | null>>();
      return input.email;
    },
    max: 1,
    windowMs: 1000,
  },
  execute: () => Effect.succeed(1),
});
// A rate limit counts in the app's storage, which the layer must provide: it is not part of the type.
assert<Equal<Requirement<typeof limited>, never>>();

const hook = {
  name: "hook",
  verify: hmacSignature({ secret: "s", header: "x-signature" }),
  input: Schema.Struct({ id: Schema.String }),
  eventId: ({ input }: { input: { readonly id: string } }) =>
    Effect.succeed(input.id),
  execute: () => Effect.void,
} as const;
const remembered = service.webhook(hook);
// A webhook remembers the events it handled in the app's storage, unless replay is off.
assert<Equal<Requirement<typeof remembered>, KeyValueStorage>>();
const everything = service.webhook({ ...hook, replay: false });
assert<Equal<Requirement<typeof everything>, never>>();

const secret = Sensitive(Schema.String);
assert<Equal<typeof secret.Type, string>>();
