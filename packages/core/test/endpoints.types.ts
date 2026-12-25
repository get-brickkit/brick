// Compile-time checks for `Brick.App({ endpoints })` and `app.endpoint()`: every endpoint here compiled on 0.18.2 and must stay so.
import { Context, Effect, Layer, Schema } from "effect";
import * as Brick from "../src";

class Actor extends Context.Service<Actor, { id: string }>()("types/Actor") {}
class Mailer extends Context.Service<Mailer, { from: string }>()(
  "types/Mailer",
) {}
const MailerLive = Layer.succeed(Mailer)({ from: "a@example.com" });

const typed = (path: string): Brick.EndpointDefinition => ({
  method: "GET",
  path,
  handler: () => Effect.succeed("ok"),
});
declare const authRoutes: Brick.EndpointDefinition[];
declare const dev: boolean;

// Lists put together from others, with the handler's `ctx` typed in what is written in place.
Brick.App({
  endpoints: [
    ...authRoutes,
    { method: "GET", path: "/ping", handler: () => Effect.succeed("ok") },
  ],
});
Brick.App({
  endpoints: [
    ...authRoutes,
    {
      method: "GET",
      path: "/p/:slug",
      handler: ({ params, set }) => {
        const slug: string | undefined = params.slug;
        set.status = 201;
        return Effect.succeed(slug);
      },
    },
    ...authRoutes,
  ],
});
Brick.App({ endpoints: [...authRoutes, typed("/a")] });
// oxlint-disable-next-line unicorn/no-useless-spread -- the spread of a literal is the case
Brick.App({ endpoints: [typed("/a"), ...[typed("/b")]] });
Brick.App({
  endpoints: [...authRoutes, ...(dev ? [typed("/a")] : []), typed("/b")],
});
Brick.App({ endpoints: dev ? authRoutes : [] });
Brick.App({ endpoints: authRoutes.map((route) => ({ ...route })) });

// An endpoint that calls an action whose own service resolves the caller from the request.
const members = Brick.Service("members", {
  middleware: [
    Brick.Middleware({
      provides: Actor,
      resolve: () => Effect.succeed({ id: "u" }),
    }),
  ],
});
const me = members.action({
  name: "me",
  input: Schema.Struct({ verbose: Schema.Boolean }),
  execute: () => Effect.map(Actor, ({ id }) => ({ id })),
});
const calls = {
  method: "GET",
  path: "/me",
  handler: ({ request }: Brick.EndpointContext) =>
    me.run({ verbose: true }, { request }),
} as const;
void Brick.App({ services: [members], endpoints: [calls] }).start();
Brick.App({ services: [members], layer: MailerLive, endpoints: [calls] });
Brick.App({
  services: [members],
  layer: MailerLive,
  endpoints: [
    {
      method: "GET",
      path: "/me",
      handler: function* ({ request }) {
        return yield* me.run({ verbose: true }, { request });
      },
    },
  ],
});
Brick.App({ services: [members] }).endpoint(calls);
Brick.App({ services: [members] }).endpoint({
  method: "GET",
  path: "/me",
  handler: ({ request }) => me.run({ verbose: false }, { request }),
});

// A property of the app's own.
const owned = {
  method: "GET",
  path: "/x",
  handler: () => Effect.succeed("ok"),
  owner: "team-a",
} as const;
interface Owned extends Brick.EndpointDefinition {
  owner: string;
}
declare const ownedRoutes: Owned[];
Brick.App({ endpoints: [owned] });
Brick.App({ endpoints: ownedRoutes });
Brick.App({ endpoints: [...ownedRoutes, owned, typed("/a")] });
Brick.App({}).endpoint(owned);
for (const route of ownedRoutes) Brick.App({}).endpoint(route);

// The parts of the types that an app names itself.
const options: Brick.AppOptions = { endpoints: [typed("/a"), owned] };
Brick.App(options);
const add = (app: Brick.App, route: Brick.EndpointDefinition) =>
  app.endpoint(route);
add(Brick.App({ layer: MailerLive }), owned);
type Added = Parameters<Brick.App["endpoint"]>[0];
const added: Added = typed("/a");
Brick.App({}).endpoint(added);

// A misspelled option in a definition written in place.
Brick.App({
  endpoints: [
    ...authRoutes,
    {
      method: "GET",
      path: "/typo",
      // @ts-expect-error no such option
      middlewares: [],
      handler: () => Effect.succeed("ok"),
    },
  ],
});
