# @brickkit/effect

Brick built on [Effect](https://effect.website) alone: services, actions, CRUD, events, schedules, webhooks, sockets and tools, with `effect/Schema` for validation and Drizzle's Effect drivers for the database. There is no Elysia, TypeBox or `@brickkit/core` at run time.

It keeps the names, routes and error JSON of `@brickkit/core`, so `@brickkit/core/client` and existing frontends work against it. It is a beta (0.16): see the guide for what is not at parity yet.

## Install

```bash
bun add @brickkit/effect effect drizzle-orm@1.0.0-rc.6
bun add @effect/sql-sqlite-bun   # SQLite on Bun
bun add @effect/sql-pg           # PostgreSQL
```

## Example

```ts
import { brick, defineService, NotFound } from "@brickkit/effect";
import { Effect, Schema } from "effect";

const pages = defineService("pages");

pages.action({
  name: "get",
  method: "GET",
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ id: Schema.String, title: Schema.String }),
  execute: ({ input }) =>
    input.id === "home"
      ? Effect.succeed({ id: input.id, title: "Home" })
      : Effect.fail(new NotFound({ message: "No such page" })),
});

const app = brick({ services: [pages] });
app.listen(3000);
```

```bash
curl "localhost:3000/api/pages/get?id=home"
# {"id":"home","title":"Home"}
```

Every callback returns an Effect, and `brick({ layer })` gives them the services your app needs.

Auth is a middleware. It resolves the caller from the request and provides it as an Effect service of your own, which actions read with `yield* Actor`. A `guard` fails to refuse a call, and `public: true` skips the middleware:

```ts
import {
  Forbidden,
  Unauthorized,
  defineService,
  middleware,
} from "@brickkit/effect";
import { Context, Effect } from "effect";

class Actor extends Context.Service<Actor, { id: string; admin: boolean }>()(
  "app/Actor",
) {}

const Authenticated = middleware({
  provides: Actor,
  resolve: ({ request }) =>
    request.headers.get("authorization") === "Bearer admin"
      ? Effect.succeed({ id: "u1", admin: true })
      : Effect.fail(new Unauthorized({ message: "Sign in" })),
  identity: (actor) => ({ id: actor.id }),
});

const admin = defineService("admin", { middleware: [Authenticated] });

admin.action({
  name: "purge",
  guard: function* () {
    if (!(yield* Actor).admin)
      return yield* new Forbidden({ message: "Admins only" });
  },
  execute: () => Effect.succeed({ purged: true }),
});
```

See [Access Control](https://brickkit.dev/docs/access-control).

## Migrating from `@brickkit/core`

Read [Migrate to @brickkit/effect](https://brickkit.dev/docs/migrate-to-effect). It has before and after code for each area, and the list of what is not at parity yet.
