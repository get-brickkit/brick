// Compile-time checks: an endpoint that sets `middleware` reads only what the middleware or the app's `layer` provides.
import { Context, Effect, Layer } from "effect";
import * as Brick from "../src";

class Actor extends Context.Service<Actor, { id: string }>()("check/Actor") {}
class Team extends Context.Service<Team, { id: string }>()("check/Team") {}
class Mailer extends Context.Service<Mailer, { from: string }>()(
  "check/Mailer",
) {}
const MailerLive = Layer.succeed(Mailer)({ from: "a@example.com" });
const SignedIn = Brick.Middleware({
  provides: Actor,
  resolve: () => Effect.succeed({ id: "u1" }),
});
const InTeam = Brick.Middleware({
  provides: Team,
  resolve: () => Effect.succeed({ id: "t1" }),
});
const route = { method: "GET", path: "/a" } as const;
const readsActor = () => Effect.map(Actor, ({ id }) => id);

// Provided by a middleware or by the layer.
Brick.App({
  layer: MailerLive,
  endpoints: [
    { ...route, middleware: [InTeam, SignedIn], handler: readsActor },
    {
      ...route,
      middleware: [SignedIn],
      handler: function* ({ params }) {
        params.id satisfies string | undefined;
        const { from } = yield* Mailer;
        return `${from} ${(yield* Actor).id}`;
      },
    },
  ],
});
const app = Brick.App({ layer: MailerLive });
app.endpoint({ ...route, middleware: [SignedIn], handler: readsActor });
app.endpoint({ ...route, middleware: [], handler: () => Mailer });

// Provided by nothing.
Brick.App({
  layer: MailerLive,
  // @ts-expect-error InTeam does not provide Actor
  endpoints: [{ ...route, middleware: [InTeam], handler: readsActor }],
});
// @ts-expect-error InTeam does not provide Actor
app.endpoint({ ...route, middleware: [InTeam], handler: readsActor });
// @ts-expect-error InTeam does not provide Actor
app.endpoint({
  ...route,
  middleware: [InTeam],
  handler: function* () {
    return (yield* Actor).id;
  },
});

// Without a `layer`, the host of `Brick.layer(app)` may provide it.
Brick.App({}).endpoint({
  ...route,
  middleware: [InTeam],
  handler: readsActor,
});
Brick.App({
  endpoints: [{ ...route, middleware: [InTeam], handler: readsActor }],
});
