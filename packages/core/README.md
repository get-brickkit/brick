# @brickkit/core

Brick on [Effect](https://effect.website): services, actions, CRUD, events and tools, with `effect/Schema` for validation and Drizzle's Effect drivers for the database.

`@brickkit/core/client` is the typed browser client, and `@brickkit/core/tanstack-query` wraps it for TanStack Query. Both import nothing from the server.

Webhooks are in `@brickkit/webhooks`, schedules in `@brickkit/schedules`, durable workflows in `@brickkit/workflows`, file storage in `@brickkit/files`, WebSockets in `@brickkit/sockets`, and the export of traces in `@brickkit/telemetry`.

## Install

```bash
bun add @brickkit/core effect drizzle-orm@1.0.0-rc.6
bun add effect @effect/sql-sqlite-bun   # SQLite on Bun
bun add effect @effect/sql-pg           # PostgreSQL
```

`app.listen()` also serves on Node 22.19 or newer. Add `@effect/platform-node` for it. SQLite, `redis()`, `redisBroker()`, `static` and the `brick` command still need Bun: see [Serve on Node](https://www.brickkit.dev/docs/node).

## Example

```ts
import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";

const pages = Brick.Service("pages");

pages.action({
  name: "get",
  method: "GET",
  public: true, // anyone may read a page
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ id: Schema.String, title: Schema.String }),
  execute: ({ input }) =>
    input.id === "home"
      ? Effect.succeed({ id: input.id, title: "Home" })
      : Effect.fail(new Brick.NotFound({ message: "No such page" })),
});

const app = Brick.App({ services: [pages] });
app.listen(3000);
```

```bash
curl "localhost:3000/api/pages/get?id=home"
# {"id":"home","title":"Home"}
```

Every callback returns an Effect, and `Brick.App({ layer })` gives them the services your app needs. In an Effect app of your own, `Brick.layer(app)` runs the same app as a `Layer` on your `HttpRouter`. See [Add Brick to an Effect app](https://www.brickkit.dev/docs/guides/add-brick-to-an-effect-app).

Auth is a middleware. It resolves the caller from the request and provides it as an Effect service of your own, which actions read with `yield* Actor`. A `guard` fails to refuse a call, and `public: true` skips the middleware:

```ts
import * as Brick from "@brickkit/core";
import { Context, Effect } from "effect";

class Actor extends Context.Service<Actor, { id: string; admin: boolean }>()(
  "app/Actor",
) {}

const Authenticated = Brick.Middleware({
  provides: Actor,
  resolve: ({ request }) =>
    request.headers.get("authorization") === "Bearer admin"
      ? Effect.succeed({ id: "u1", admin: true })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
  identity: (actor) => ({ id: actor.id }),
});

const admin = Brick.Service("admin", { middleware: [Authenticated] });

admin.action({
  name: "purge",
  guard: function* () {
    if (!(yield* Actor).admin)
      return yield* new Brick.Forbidden({ message: "Admins only" });
  },
  execute: () => Effect.succeed({ purged: true }),
});
```

See [Guards](https://www.brickkit.dev/docs/guards).
