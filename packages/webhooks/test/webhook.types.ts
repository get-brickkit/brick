// What `webhook` infers and checks. `tsc` is the test.
import * as Brick from "@brickkit/core";
import { Context, Effect, Schema } from "effect";
import { hmacSignature, webhook } from "@brickkit/webhooks";
import { assert, type Equal } from "../../core/test/type-assert";

type Requirement<A> = A extends { readonly "~requires"?: infer R }
  ? Exclude<R, undefined>
  : never;

class Mailer extends Context.Service<
  Mailer,
  { send: (to: string) => Effect.Effect<void> }
>()("types/WebhookMailer") {}
class Billing extends Context.Service<
  Billing,
  { charge: Effect.Effect<void> }
>()("types/WebhookBilling") {}
class Gone extends Schema.TaggedError<Gone>()(
  "Gone",
  { message: Schema.String },
  { httpApiStatus: 410 },
) {}

const database = Brick.Database("types", { sqlite: ":memory:", tables: {} });
const mailing = Brick.Service("mailing", { database, uses: [Mailer] });
const verify = hmacSignature({ secret: "s", header: "x-signature" });
const input = Schema.Struct({ id: Schema.String, amount: Schema.Number });

const hook = webhook(mailing, {
  name: "ok",
  verify,
  input,
  eventId: ({ input, headers }) => {
    assert<Equal<typeof input.amount, number>>();
    assert<Equal<typeof headers, Headers>>();
    return Effect.succeed(input.id);
  },
  execute: ({ input, ctx, rawBody, eventId }) => {
    assert<Equal<typeof input.id, string>>();
    assert<Equal<typeof input.amount, number>>();
    assert<Equal<typeof rawBody, Uint8Array>>();
    assert<Equal<typeof eventId, string | undefined>>();
    assert<Equal<"db" extends keyof typeof ctx ? true : false, true>>();
    assert<Equal<"nothing" extends keyof typeof ctx ? true : false, false>>();
    return Mailer.use((mailer) => mailer.send(input.id));
  },
});
assert<
  Equal<
    Requirement<typeof hook>,
    | Mailer
    | Brick.DatabaseService<
        typeof database extends Brick.DatabaseHandle<infer D, any> ? D : never
      >
  >
>();

webhook(mailing, {
  name: "missing",
  verify,
  input,
  // @ts-expect-error Billing is not in `uses`
  execute: () => Billing.use((billing) => billing.charge),
});
webhook(mailing, {
  name: "declared",
  verify,
  input,
  errors: [Gone],
  execute: () => Effect.fail(new Gone({ message: "gone" })),
});
webhook(mailing, {
  name: "undeclared",
  verify,
  input,
  // @ts-expect-error Gone is not declared: add its class to errors: [...]
  execute: () => Effect.fail(new Gone({ message: "gone" })),
});
// A service without `uses` checks nothing.
webhook(Brick.Service("plain"), {
  name: "unchecked",
  verify,
  input,
  execute: function* () {
    yield* Billing;
  },
});

// A webhook skips the middleware, so nothing provides what one would.
class Actor extends Context.Service<Actor, { id: string }>()(
  "types/WebhookActor",
) {}
const Auth = Brick.Middleware({
  provides: Actor,
  resolve: () => Effect.succeed({ id: "1" }),
});
// @ts-expect-error `execute` cannot need what only the middleware provides
webhook(Brick.Service("guarded", { middleware: [Auth] }), {
  name: "actor",
  verify,
  input,
  execute: function* () {
    yield* Actor;
  },
});
