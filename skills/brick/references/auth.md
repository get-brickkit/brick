# Auth: middleware, actor, guard, public

Docs: `https://www.brickkit.dev/docs/authentication.md`, `/docs/guards.md`, `/docs/guides/add-better-auth.md`, `/docs/guides/protect-actions-with-api-keys.md`

```ts title="src/articles.ts"
import * as Brick from "@brickkit/core";
import { Context, Effect, Schema } from "effect";

interface User {
  readonly id: string;
  readonly role: "reader" | "editor";
}
declare const readSession: (
  request: Request,
) => Effect.Effect<User | undefined>;

export class Actor extends Context.Service<Actor, User>()("app/Actor") {}

export const Authenticated = Brick.Middleware({
  provides: Actor,
  resolve: function* ({ request }) {
    const user = yield* readSession(request);
    if (!user) return yield* new Brick.Unauthorized({ message: "Sign in" });
    return user;
  },
  identity: (user) => ({ id: user.id }), // also label and tenant
});

const articles = Brick.Service("articles", { middleware: [Authenticated] });

export const publish = articles.action({
  name: "publish",
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ by: Schema.String }),
  guard: function* () {
    if ((yield* Actor).role !== "editor")
      return yield* new Brick.Forbidden({ message: "Editors only" });
  },
  execute: function* () {
    return { by: (yield* Actor).id };
  },
});

// Without a request, provide an actor of the app's own type.
export const publishAsSystem = (id: string) =>
  publish
    .run({ id })
    .pipe(Effect.provideService(Actor, { id: "system:jobs", role: "editor" }));
```

## The middleware resolves the caller

- Read the caller with `const actor = yield* Actor`. It is never null.
- For an optional actor, make the service type `Session | undefined`. The middleware may then resolve `undefined`, with an `identity` that returns `undefined` too.
- `resolve` runs once per call. It must fail with `Unauthorized` for a caller without credentials. A middleware that resolves for everyone protects nothing, and lint cannot see that.
- A value derived from the request, such as the active team or the locale, is another middleware with its own `Context.Service`. List it after the one it reads: `middleware: [Authenticated, TeamFromHeader]`.
- There is no `context`, `identity` or `authorize` option on a service or an action. Defining one throws.

## `guard` refuses a call

- A `guard` fails to refuse: `Forbidden` answers 403 and `Unauthorized` 401. It succeeds with nothing to allow.
- A guard that returns a value (`false`, `null`, a row) is a type error. It answers 500 when a cast or a mixed ternary hides the value.
- For a check that returns a boolean, read it and fail: `if (!(yield* isEditor)) return yield* new Forbidden({ message })`. `Effect.asVoid` on it lets every call through.
- Share checks as `Effect<void, Forbidden, Actor>` helpers that read the actor themselves.

## What is public

- `public: true` skips the middleware. Anyone may call the action, and `yield* Actor` in it is a type error. Give it a `rateLimit`: see `rate-limits.md`.
- An action in a service without middleware is open too. `brick lint` (`explicit-access`) wants `public: true`, a `guard` or `dashboard: true` on it.
- CRUD `access: "public"` and webhooks also skip the middleware. Sockets, raw sockets and a plugin's `routes.endpoint` take `public: true`.
- A raw endpoint is open unless it lists `middleware` itself: see `endpoints.md`.

## A call without a request needs an actor

- `action.run` requires `Actor` in its type for an action that is not public. A listener, a schedule, a workflow or a webhook provides a system actor, as above. A test does the same: see `testing.md`.
- `run(input, { request })` passes a request instead, with the headers that the middleware reads.
- Never put an actor in `Brick.App({ layer })`. Every in-process call that forgot its actor would run as it.

## The identity is what Brick keys by

- `identity` returns `{ id, label?, tenant? }`. It feeds the audit log, `per: "actor"` rate limits and `yield* CurrentIdentity`.
- A service with an audit table or a `per: "actor"` limit needs a middleware with an `identity`. The app does not start without it.
- `yield* DashboardIdentity` reads who the dashboard let in.

## Better Auth on Postgres

Better Auth's Drizzle adapter awaits its queries, so give it `Brick.PromiseDatabase`. It uses the same connections, so never open a second pool. The Better Auth CLI writes the tables with `bunx auth generate --config src/auth-cli.ts --output src/auth-schema.ts`. This is the first of four:

```ts title="src/auth-schema.ts"
import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});
```

```ts title="src/better-auth.ts"
import * as Brick from "@brickkit/core";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { Config, Context, Effect, Layer } from "effect";
import * as schema from "./auth-schema";

export const appDb = Brick.Database("app", {
  postgres: Config.Redacted("DATABASE_URL"),
  tables: { ...schema }, // and your own tables
});

const makeAuth = Effect.map(Brick.PromiseDatabase(appDb), (db) =>
  betterAuth({
    database: drizzleAdapter(db, { provider: "pg", schema, transaction: true }),
    emailAndPassword: { enabled: true },
  }),
);
class Auth extends Context.Service<Auth, Effect.Success<typeof makeAuth>>()(
  "app/Auth",
) {}
const AuthLive = Layer.effect(Auth)(makeAuth).pipe(Layer.provide(appDb.layer));

class Member extends Context.Service<Member, { id: string }>()("app/Member") {}
const SignedIn = Brick.Middleware({
  provides: Member,
  resolve: function* ({ request }) {
    const auth = yield* Auth;
    const session = yield* Effect.promise(() =>
      auth.api.getSession({ headers: request.headers }),
    );
    if (!session) return yield* new Brick.Unauthorized({ message: "Sign in" });
    return { id: session.user.id };
  },
  identity: (member) => ({ id: member.id }),
});
const profile = Brick.Service("profile", {
  database: appDb,
  middleware: [SignedIn],
});

const authRoute = ({ request }: { request: Request }) =>
  Effect.flatMap(Auth, (auth) => Effect.promise(() => auth.handler(request)));

export default Brick.App({
  services: [profile],
  layer: AuthLive,
  endpoints: [
    { method: "GET", path: "/api/auth/*", handler: authRoute },
    { method: "POST", path: "/api/auth/*", handler: authRoute },
  ],
});
```

- `src/auth-cli.ts` is a config that the Better Auth CLI can load without the app. `/docs/guides/add-better-auth.md` has it, with the packages to install.
- Create the tables with `brick db generate` and `brick db migrate`.
- Do not name a Brick service `auth`. Its routes would also start with `/api/auth`.
- Do not call this `auth` inside `runInTransaction`. It needs a second connection there: see `database.md`.
- In the browser, sign in with Better Auth's own client. The session cookie then goes with each call to the same origin.
- On Cloudflare, follow `/docs/guides/better-auth-on-cloudflare.md`.
