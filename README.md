<div align="center">
  <picture>
    <source srcset="./banner-dark.svg" media="(prefers-color-scheme: dark)"/>
    <source srcset="./banner-light.svg" media="(prefers-color-scheme: light)"/>
    <img src="./banner-light.svg" alt="Brick logo" width="160"/>
  </picture>

[![npm](https://img.shields.io/npm/dm/@brickkit/core?style=flat&colorA=000000&colorB=000000)](https://www.npmjs.com/package/@brickkit/core)
[![npm version](https://img.shields.io/npm/v/@brickkit/core.svg?style=flat&colorA=000000&colorB=000000)](https://www.npmjs.com/package/@brickkit/core)
[![Socket](https://socket.dev/api/badge/npm/package/@brickkit/core)](https://socket.dev/npm/package/@brickkit/core)
[![GitHub stars](https://img.shields.io/github/stars/get-brickkit/brick?style=flat&colorA=000000&colorB=000000)](https://github.com/get-brickkit/brick/stargazers)

  <p>
    <a href="https://github.com/get-brickkit/brick/issues">Issues</a>
    ·
    <a href="./CONTRIBUTING.md">Contributing</a>
    ·
    <a href="./CHANGELOG.md">Changelog</a>
  </p>
</div>

# Brick

Brick is a TypeScript backend framework on Bun and [Effect](https://effect.website). You define services with validated actions, mount them with `Brick.App()`, and get an HTTP server with OpenAPI output and a typed client. Every callback returns an Effect, schemas are `effect/Schema`, and the database is Drizzle's Effect driver.

## Install

You need Bun 1.2 or later. An app can also [serve on Node](https://www.brickkit.dev/docs/node) 22.19 or newer, while the `brick` command and SQLite still need Bun.

```sh
bun add @brickkit/core effect drizzle-orm@1.0.0-rc.6
bun add -d @brickkit/cli
```

Or create a working app, with a database, tests and lint, in a new folder:

```sh
bunx @brickkit/cli new my-app
```

## Build a minimal API

Define a service and export the app that mounts it, in `src/app.ts`:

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

export default Brick.App({ services: [pages] });
```

Start it, and it restarts when you save a file:

```sh
bunx brick dev src/app.ts
```

This serves `http://localhost:4000/api/pages/get?id=home`, and a dashboard at `http://127.0.0.1:9400`.

Inspect the same app without starting it:

```sh
bunx brick gen openapi src/app.ts --output openapi.json
bunx brick info src/app.ts
```

Every command that takes an entry needs a module that exports the app, as its default export or as `app`, and does not call `.listen()`: `brick dev` and `brick start` do that. To start the server yourself, call `.listen()` in a separate file. The [CLI reference](https://www.brickkit.dev/docs/cli) covers every command.

## Packages

| Package               | Directory             | What it holds                                                                                                                                                                  |
| --------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@brickkit/core`      | `packages/core/`      | Services, actions, CRUD, events, the `Brick.App()` server and testing helpers. The browser client is at `@brickkit/core/client` and `/tanstack-query`.                         |
| `@brickkit/cli`       | `packages/cli/`       | The `brick` binary: `new`, `add`, `dev`, `start`, `build`, `worker`, `gen`, `lint`, `db`, `events`, `schedules` and `info`, plus the Vite client plugin and the dev dashboard. |
| `@brickkit/files`     | `packages/files/`     | Files per tenant in S3 or a local folder, with short-lived signed links.                                                                                                       |
| `@brickkit/schedules` | `packages/schedules/` | Schedules: cron expressions and intervals, run once among all processes that share a table.                                                                                    |
| `@brickkit/sockets`   | `packages/sockets/`   | WebSockets: typed sockets with rooms and replay, raw sockets for a third party's client, and a Redis broker.                                                                   |
| `@brickkit/telemetry` | `packages/telemetry/` | Traces: the spans of requests, actions and SQL, sent to an OpenTelemetry backend over OTLP.                                                                                    |
| `@brickkit/webhooks`  | `packages/webhooks/`  | Webhooks: routes a provider calls, verified on the raw body and run once for each event.                                                                                       |
| `@brickkit/workflows` | `packages/workflows/` | Durable workflows: `durable(run)` for listeners and schedules, on the app's own database.                                                                                      |
| `@brickkit/alchemy`   | `packages/alchemy/`   | Runs an app on Cloudflare through Alchemy: a Worker, a queue, crons, buckets and Durable Objects, made from the app itself.                                                    |

The docs site is in `www/`, with content in `www/content/docs`. Example apps are in `examples/`.

## Star history

[![Stars of Brick over time, with a line for each release](./star-history.png)](https://www.star-history.com/?repos=get-brickkit%2Fbrick&type=timeline&releases=&legend=bottom-right)

## Contribute

Read `CONTRIBUTING.md` for setup, checks, and hook behavior. Small starter tasks carry the `good first issue` label. The project is MIT licensed.
