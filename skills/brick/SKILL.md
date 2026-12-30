---
name: brick
description: Guides work on TypeScript backends built with Brick (`@brickkit/core`) on Bun and Effect. Use when a project imports @brickkit/core or @brickkit/cli, or when adding or changing a service, action, CRUD resource, guard, auth middleware, Better Auth, database, migration, event listener, webhook, schedule, workflow, WebSocket, file upload, rate limit, raw endpoint, typed client, MCP tool or test in one.
---

# Brick

Brick is a backend framework on Bun and Effect 4. A service owns tables and typed actions, and Brick serves the actions over HTTP.

**Open the topic file before you write that kind of code.** They are in `references/`: actions, errors, auth, layers, database, crud, events, schedules, workflows, background, sockets, webhooks, telemetry, rate-limits, files, endpoints, client, tools, plugins, testing, cli, hosting (`.md`). To find an option: `grep -rl rateLimit references/`.

The installed version is in `node_modules/@brickkit/core/package.json`, and its API in `dist/*.d.ts` there. A copy of this skill outside that package can be older.

These mistakes cost the most:

1. `yield*` every Effect. One you drop never runs. Never `await` or `throw` in a callback.
2. A `guard` fails to refuse and succeeds with nothing. It never returns a boolean.
3. A raw endpoint is public unless it lists `middleware` itself.
4. A service never imports another service's table. Call its action.
5. A CRUD `scope` returns `undefined` for `create`. A `beforeCreate` hook sets the owner.
6. Effect 4 is not Effect 3 (`Context.Service`, `effect/Schema`, `effect/http`). Check `node_modules/effect/dist/*.d.ts`, never your memory.
7. After each change, run `brick lint`, `tsc --noEmit` and `bun test`.

## A service, an action and its test

```ts title="src/orders.ts"
import * as Brick from "@brickkit/core";
import { eq } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Config, Context, Effect, Schema } from "effect";

export const orders = sqliteTable("orders", {
  id: text("id").primaryKey(),
  status: text("status").notNull(),
});
export const database = Brick.Database("orders", {
  sqlite: Config.String("DATABASE_FILE"), // :memory: in .env.test
  tables: { orders },
});

export class Actor extends Context.Service<Actor, { id: string }>()(
  "app/Actor",
) {}
const Authenticated = Brick.Middleware({
  provides: Actor,
  // A demo check. Look up a session here.
  resolve: ({ request }) =>
    request.headers.get("authorization") === "Bearer demo"
      ? Effect.succeed({ id: "u1" })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
});
export const ordersService = Brick.Service("orders", {
  database,
  middleware: [Authenticated],
});

class AlreadyShipped extends Schema.TaggedError<AlreadyShipped>()(
  "AlreadyShipped",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

// POST /api/orders/ship
export const ship = ordersService.action({
  name: "ship",
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ status: Schema.String }),
  errors: [AlreadyShipped],
  execute: function* ({ input, ctx }) {
    const mine = eq(orders.id, input.id);
    const [order] = yield* ctx.db.select().from(orders).where(mine);
    if (!order) return yield* new Brick.NotFound({ message: "No such order" });
    if (order.status === "shipped")
      return yield* new AlreadyShipped({ message: "Already shipped" });
    yield* ctx.db.update(orders).set({ status: "shipped" }).where(mine);
    return { status: "shipped" };
  },
});

// In src/app.ts: export default Brick.App({ services: [ordersService] });
```

```ts title="src/orders.test.ts"
import { syncSchema } from "@brickkit/core";
import { TestApp } from "@brickkit/core/testing";
import { expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { Actor, database, orders, ordersService, ship } from "./orders";

const tables = Layer.effectDiscard(syncSchema(database)).pipe(
  Layer.provide(database.layer),
);
const test = Layer.mergeAll(
  TestApp.layer({ services: [ordersService], layer: tables }),
  Layer.succeed(Actor)({ id: "u1" }),
);

it("ships an order once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* database.Database;
      yield* db.insert(orders).values({ id: "o1", status: "paid" });
      expect(yield* ship.run({ id: "o1" })).toEqual({ status: "shipped" });
      const error = yield* Effect.flip(ship.run({ id: "o1" }));
      expect(error._tag).toBe("AlreadyShipped");
    }).pipe(Effect.provide(test)),
  ));
```

## Open the topic file first

| To do this                                                                 | Read                        |
| -------------------------------------------------------------------------- | --------------------------- |
| Write a service or an action, choose schemas, call or read another service | `references/actions.md`     |
| Fail with a typed error, map a library's error                             | `references/errors.md`      |
| Sign users in, Better Auth, `middleware`, `Actor`, `guard`, `public`       | `references/auth.md`        |
| Provide a client or a mailer, `uses`, `Config` and secrets                 | `references/layers.md`      |
| Query, transactions, migrations, patches, audit log, `PromiseDatabase`     | `references/database.md`    |
| CRUD, `access`, row `scope`, hooks, record actions, commands               | `references/crud.md`        |
| Emit an event, write a listener, retries, dead deliveries                  | `references/events.md`      |
| Run at a time or an interval, `cron`, `every`, test a schedule             | `references/schedules.md`   |
| Durable steps, sleeps of days, approvals                                   | `references/workflows.md`   |
| Pollers that start with the app, API and worker processes                  | `references/background.md`  |
| WebSockets, rooms, presence, the browser's `token`                         | `references/sockets.md`     |
| Verify and receive a webhook, such as Stripe's                             | `references/webhooks.md`    |
| Send traces to an OpenTelemetry backend (OTLP)                             | `references/telemetry.md`   |
| `rateLimit` per IP, caller or key, `Brick.Storage`, Redis                  | `references/rate-limits.md` |
| Upload and store files, S3, signed links, `putStream`                      | `references/files.md`       |
| Raw endpoints, route rules, CORS, serve a front end with `static`          | `references/endpoints.md`   |
| Call the API from a browser or a typed client                              | `references/client.md`      |
| Tools for AI agents, an MCP endpoint                                       | `references/tools.md`       |
| Build or use a plugin                                                      | `references/plugins.md`     |
| Test with `TestApp`, a fake clock, fake services                           | `references/testing.md`     |
| `brick new`, `add`, `dev`, `lint`, `build`, the dashboard, debugging       | `references/cli.md`         |
| Run inside an Effect app, TanStack Start or Cloudflare                     | `references/hosting.md`     |

## Old versions and the docs

- An app that imports `@brickkit/effect`, `@brickkit/crud`, Elysia or TypeBox, or writes Promise callbacks, runs an older Brick. Read `https://www.brickkit.dev/docs/upgrade-from-0-16.md` before you change it.
- An app that calls `service.schedule`, `service.webhook`, `service.socket` or `Brick.Files`, or writes `workflow: true` or `telemetry:`, follows `https://www.brickkit.dev/docs/upgrade-from-0-21.md`.
- An app that calls `brick({ ... })`, `defineService` or another `define*` function, or `defineSecret`, runs 0.17. Read `https://www.brickkit.dev/docs/upgrade-from-0-17.md`.
- `https://www.brickkit.dev/llms.txt` lists every docs page. Each page has a `.md` URL. `/docs/reference/cheatsheet.md` has the most-used calls, `/docs/reference/api.md` every export, and `/docs/guides.md` one recipe per task.
- Read the package scripts and the existing services before you change code.
