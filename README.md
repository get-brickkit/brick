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
    <a href="https://github.com/get-brickkit/brick/releases">Releases</a>
  </p>
</div>

# Brick

Brick is a TypeScript backend framework on Bun and [Effect](https://effect.website). You define services with validated actions, mount them with `Brick.App()`, and get an HTTP server with OpenAPI output and a typed client. Every callback returns an Effect, schemas are `effect/Schema`, and the database is Drizzle's Effect driver.

## Install

You need Bun 1.2 or later.

```sh
bun add @brickkit/core effect drizzle-orm@1.0.0-rc.6
bun add -d @brickkit/cli
```

Or create a working app, with a database, tests and lint, in a new folder:

```sh
bunx @brickkit/cli new my-app
```

## Build a minimal API

Define a service, mount it, and start the server.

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
app.listen(4000);
```

This serves `GET /api/pages/get?id=home`.

Inspect the same app without starting it:

```sh
brick gen openapi src/app.ts --output openapi.json
brick info src/app.ts
```

The entry module must export the app, as its default export or as `app`, and must not call `.listen()` inside it. Keep the listener in a separate bootstrap file. The [CLI reference](https://www.brickkit.dev/docs/cli) covers every command.

## Packages

| Package             | Directory           | What it holds                                                                                                                                                                         |
| ------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@brickkit/core`    | `packages/core/`    | Services, actions, CRUD, events, schedules, workflows, sockets, the `Brick.App()` server and testing helpers. The browser client is at `@brickkit/core/client` and `/tanstack-query`. |
| `@brickkit/cli`     | `packages/cli/`     | The `brick` binary: `new`, `add`, `dev`, `start`, `build`, `worker`, `gen`, `lint`, `db`, `events`, `schedules` and `info`, plus the Vite client plugin and the dev dashboard.        |
| `@brickkit/alchemy` | `packages/alchemy/` | Runs an app on Cloudflare through Alchemy: a Worker, a queue, crons, buckets and Durable Objects, made from the app itself.                                                           |

The docs site is in `www/`, with content in `www/content/docs`. Example apps are in `examples/`.

## Develop and test

```sh
bun install
bun test packages
```

`bun test packages` runs the framework tests. The Postgres suites skip unless `TEST_DATABASE_URL` points at a database.

Run the full gate before you push:

```sh
bun run check
```

`bun run check` runs lint, format check, build, typecheck, and tests. Each package also has `lint`, `lint:fix`, `format`, and `format:check`. Shared config lives in `.oxlintrc.json` and `.oxfmtrc.json`.

## Star history

[![Star History Chart](https://api.star-history.com/svg?repos=get-brickkit/brick&type=date&legend=top-left)](https://www.star-history.com/?repos=get-brickkit%2Fbrick&type=date&legend=top-left)

## Contribute

Read `CONTRIBUTING.md` for setup, checks, and hook behavior. Small starter tasks carry the `good first issue` label. The project is MIT licensed.
