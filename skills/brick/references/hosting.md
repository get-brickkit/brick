# Run inside another host

Docs: `https://www.brickkit.dev/docs/guides/add-brick-to-an-effect-app.md`, `/docs/guides/mount-brick-in-tanstack-start.md`, `/docs/guides/run-on-cloudflare.md`, `/docs/reference/cloudflare-worker.md`, `/docs/deploy.md`

## Check the host

`host` in `brick.config.ts` says where the app runs: `"server"` (default), `"vercel"` or `"cloudflare"`, or `{ name, ... }` with `sleeps` (server), or `plan` and `background: "elsewhere"` (vercel). `brick lint` (`brick/host`) and `brick build [--host]` then say what it cannot run, and `brick add schedule`, `workflow`, `listener` and `socket` print a note. An error stops the build. The check reads the app as it loads, so set the variables of production for the build. Docs: `/docs/hosts.md`.

- On Vercel, schedules, listeners and workflows need a worker: `BRICK_ROLE=worker` on the same database, and `background: "elsewhere"`. The build of an app with a listener or a schedule then makes `api` the default role.
- Vercel keeps no files (SQLite, `s3({ local })`), and `memory()` counts per instance. Use Postgres, a bucket and `redis()`. Typed sockets need `redisBroker()` and a secret.
- Never set `background: "elsewhere"` unless that worker runs.

## Serve on Node

Docs: `/docs/node.md`. Bun is the choice unless the app has to run on Node.

- Node 22.19 or newer, and `bun add @effect/platform-node` (or `npm install`). `app.listen(port)` and `app.serve({ port })` then serve HTTP and sockets.
- For a host that takes a `node:http` server: `createServer(app)` of `@brickkit/core/node`. It does not listen.
- Still Bun only: SQLite, `redis()`, `redisBroker()`, `static` and every `brick` command. The `dashboard` needs `startProductionDashboard` there, and its Schedules and Workflows views need Bun. Brick does not build for Node: compile with `tsc` (`"type": "module"`, `"module": "nodenext"`, `"types": ["node"]`, `"skipLibCheck": true`, and `.js` on relative imports) and run it with `node --env-file=.env`, as Node reads no `.env` itself.
- A taken port: `listen` returns, `app.start()` rejects and the process exits with code 1. A refused socket upgrade closes the connection. `createServer(app)` answers every request: a listener of your own has to start its answer before it returns.

## Mounted through `app.fetch`

For TanStack Start, `Bun.serve` or another server that passes requests to `app.fetch`:

- Nothing starts event delivery, schedules or a plugin's start hooks. Call `await app.start()` and `await app.events?.start()`, or run `brick worker` beside it. Otherwise Brick warns once, at the first request.
- `app.fetch` does not serve sockets.
- On a Node server (Vite, TanStack Start, Nitro), Postgres and `s3()` work. SQLite, `redis()`, `redisBroker()` and `static` need Bun.

## Inside an Effect app

```ts title="src/main.ts"
import * as Brick from "@brickkit/core";
import { Context, Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServer } from "effect/http";

class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string) => Effect.Effect<void> }
>()("shop/Mailer") {}
const MailerLive = Layer.succeed(Mailer)({ send: (to) => Effect.log(to) });

const shop = Brick.Service("shop", { uses: [Mailer] });
shop.action({
  name: "order",
  public: true,
  input: Schema.Struct({ email: Schema.String }),
  output: Schema.Struct({ ok: Schema.Boolean }),
  execute: function* ({ input }) {
    yield* (yield* Mailer).send(input.email);
    return { ok: true };
  },
});

// Without a `layer`: the host provides the Mailer.
export const app = Brick.App({ services: [shop] });

// Merge the host's own routes in here.
const AppLive = Layer.mergeAll(Brick.layer(app)).pipe(
  Layer.provide(MailerLive),
  Layer.provide(HttpServer.layerServices),
);
export const { handler, dispose } = HttpRouter.toWebHandler(AppLive);
```

- `Brick.layer(app)` is a `Layer`. It adds Brick's routes (`/api/*`, `/_brick/*`, `/_health`, the docs pages) to the host's `HttpRouter`. It starts with the layer and stops with its scope.
- Merge it with the host's routes, provide the host's services with `Layer.provide`, and serve it with `HttpRouter.serve`, `toWebHandler` or `toHttpEffect`.
- The type of `app` carries what it still needs: each service's `uses`, what the middleware needs, and the client of a database without a URL. A missing one is a type error.
- A layer that both sides use is built once.
- Such an app has no `fetch`, `listen`, `serve` or `start` of its own. Using one is a type error, and a clear error at start.
- The router does not serve sockets or the `dashboard`.
- A duplicate route fails the build. When the host has its own `/docs` or `/openapi.json`, pass `docs: false`.
- Host code reads `yield* Brick.RunningApp`. Its `run(effect)` gives an effect the databases and events: `run(emitEvent(ref, payload))`. Its `drain` delivers what is due.
- The CLI reads the same exported `app`.
- `@brickkit/core/host` is for platform adapters only.

## On Cloudflare

`@brickkit/alchemy/cloudflare` runs an app as a Worker through Alchemy 2. Install the exact beta that its peers name.

```ts title="worker.ts"
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as BrickCloudflare from "@brickkit/alchemy/cloudflare";
import * as Brick from "@brickkit/core";
import { pgTable, text } from "drizzle-orm/pg-core";
import { Redacted } from "effect";

const orders = pgTable("orders", { id: text("id").primaryKey() });
const database = Brick.Database("shop", {
  engine: "postgres", // no URL
  tables: { orders },
});
const app = Brick.App({ services: [Brick.Service("orders", { database })] });

const ShopHyperdrive = Cloudflare.Hyperdrive.Connection("ShopDb", {
  origin: {
    scheme: "postgres",
    host: "db.example.com",
    port: 5432,
    database: "shop",
    user: "shop",
    password: Redacted.make(process.env.SHOP_DB_PASSWORD ?? ""),
  },
  caching: { disabled: true },
});

export default BrickCloudflare.Worker("Shop", {
  main: import.meta.url,
  app,
  databases: { shop: ShopHyperdrive },
  placement: { region: "aws:us-east-2" }, // beside the database
});
```

- Leave the places out of the app: `Brick.Database("shop", { engine: "postgres", tables })` without a URL, `files("receipts")` of `@brickkit/files` without a driver, and no `storage`.
- Pass a `Cloudflare.Hyperdrive.Connection` per database. Each needs `caching: { disabled: true }`, because the default serves reads up to a minute old.
- The services in `uses` go in the Worker's `layer`.
- `placement` runs the Worker beside a database in one region.
- It creates only what the app uses: a Queue, a Cron Trigger per schedule, R2 buckets, and Durable Objects for rate limits, webhook replay, sockets and workflows. `config` becomes secrets.
- These stop the deploy with a clear error: a schedule under a minute, an interval that does not divide an hour or a day, a cron with seconds, a database with a URL, a connection that caches, and missing config.
- These do not run there: `s3()`, `redis()`, SQLite, `app.events` Promises, `static` and the dashboard.
- Run it locally with `alchemy dev`. Never run `alchemy deploy` unless you were asked to.
- For a site beside the API, read `/docs/guides/front-end-on-cloudflare.md`.
