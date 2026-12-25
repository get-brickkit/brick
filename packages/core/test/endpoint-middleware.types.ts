// Compile-time checks for an endpoint's `middleware`: `bun run typecheck` fails when one regresses.
import { Context, Effect, Layer } from "effect";
import * as Brick from "../src";

class Actor extends Context.Service<Actor, { id: string }>()("types/Actor") {}
class Sessions extends Context.Service<Sessions, { user: string }>()(
  "types/Sessions",
) {}
class Mailer extends Context.Service<
  Mailer,
  { send: (to: string) => Effect.Effect<void> }
>()("types/Mailer") {}

const Authenticated = Brick.Middleware({
  provides: Actor,
  error: Brick.Unauthorized,
  resolve: () => Effect.succeed({ id: "u" }),
});
const FromSessions = Brick.Middleware({
  provides: Actor,
  resolve: function* () {
    return { id: (yield* Sessions).user };
  },
});
const SessionsLive = Layer.succeed(Sessions)({ user: "u" });
const MailerLive = Layer.succeed(Mailer)({ send: () => Effect.void });

// The handler reads what a listed middleware provides, and its `ctx` is typed.
void Brick.App({
  endpoints: [
    {
      method: "GET",
      path: "/me/:id",
      middleware: [Authenticated],
      handler: function* ({ params }) {
        const id: string | undefined = params.id;
        return { id, me: (yield* Actor).id };
      },
    },
    {
      method: "GET",
      path: "/effect",
      middleware: [Authenticated],
      handler: ({ query, set }) => {
        set.status = 201;
        return Effect.map(Actor, ({ id }) => id + String(query.a));
      },
    },
    { method: "GET", path: "/open", handler: () => Effect.succeed("ok") },
  ],
}).start();

// Without it, the app still needs Actor: it cannot run by itself.
const open = Brick.App({
  endpoints: [
    {
      method: "GET",
      path: "/me",
      handler: function* () {
        return (yield* Actor).id;
      },
    },
  ],
});
// @ts-expect-error no middleware provides Actor
void open.start();

// With a layer the endpoint that needs it is the error.
Brick.App({
  layer: MailerLive,
  endpoints: [
    {
      method: "GET",
      path: "/mail",
      handler: () => Effect.flatMap(Mailer, (mailer) => mailer.send("a")),
    },
    // @ts-expect-error neither the layer nor a middleware provides Actor
    {
      method: "GET",
      path: "/me",
      handler: function* () {
        return (yield* Actor).id;
      },
    },
  ],
});

// What the middleware itself needs comes from the layer.
void Brick.App({
  layer: SessionsLive,
  endpoints: [
    {
      method: "GET",
      path: "/me",
      middleware: [FromSessions],
      handler: () => Effect.map(Actor, ({ id }) => id),
    },
  ],
}).start();
Brick.App({
  layer: MailerLive,
  endpoints: [
    // @ts-expect-error Sessions is missing
    {
      method: "GET",
      path: "/me",
      middleware: [FromSessions],
      handler: () => Effect.map(Actor, ({ id }) => id),
    },
  ],
});

// A typo would leave the endpoint open, so it is an error.
Brick.App({
  endpoints: [
    {
      method: "GET",
      path: "/typo",
      // @ts-expect-error no such option
      middlewares: [Authenticated],
      handler: () => Effect.succeed("ok"),
    },
  ],
});

// `app.endpoint()` checks the same.
const app = Brick.App({ services: [], layer: MailerLive });
app.endpoint({
  method: "GET",
  path: "/me",
  middleware: [Authenticated],
  handler: function* ({ params }) {
    yield* (yield* Mailer).send(String(params.id));
    return (yield* Actor).id;
  },
});
app.endpoint(
  // @ts-expect-error no middleware provides Actor
  {
    method: "GET",
    path: "/me",
    handler: function* () {
      return (yield* Actor).id;
    },
  },
);

// A handler may use the scope of the request, and a definition typed as such is not checked.
void Brick.App({
  endpoints: [
    {
      method: "GET",
      path: "/scoped",
      handler: () =>
        Effect.acquireRelease(Effect.succeed("ok"), () => Effect.void),
    },
  ],
}).start();
const typed: Brick.EndpointDefinition = {
  method: "GET",
  path: "/typed",
  handler: () => Effect.map(Actor, ({ id }) => id),
};
void Brick.App({ endpoints: [typed] }).start();
app.endpoint(typed);
