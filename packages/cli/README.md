# @brickkit/cli

The `brick` command for [Brick](https://www.brickkit.dev) apps: it creates, runs, builds, checks and inspects an app made with `Brick.App()` of `@brickkit/core`. It also has a Vite plugin for the typed client and a dashboard for development and production.

You need Bun 1.2 or later. To start a new app:

```sh
bunx @brickkit/cli new my-app
cd my-app
bun dev
```

To add the CLI to a project:

```sh
bun add @brickkit/core effect drizzle-orm@1.0.0-rc.6
bun add -d @brickkit/cli
```

## Commands

Each command loads the entry, a module that exports the app as its default export or as `app`. The entry does not call `.listen()`:

```ts
import * as Brick from "@brickkit/core";
import { Effect } from "effect";

const pages = Brick.Service("pages");

pages.action({
  name: "ping",
  method: "GET",
  public: true,
  execute: () => Effect.succeed({ ok: true }),
});

export default Brick.App({ services: [pages] });
```

Pass the entry as an argument, or set it in `brick.config.ts`. With a `brick.config.ts`, the default is `src/app.ts`. In a terminal, start the installed command with `bunx`, such as `bunx brick dev`. A `package.json` script needs only `brick`.

```sh
brick new [name]                 # create a working app in a new folder
brick add <kind> <name>          # write a service, action, listener and so on in its place
brick dev [entry]                # run, restart on each change, and serve the dashboard
brick start [entry]              # run in production, as an API, a worker, or both
brick worker [entry]             # deliver events and run schedules, with no HTTP
brick build [entry]              # bundle the app into one server.js, or one executable with --compile
brick db generate|migrate|push   # write migrations and apply them
brick gen openapi|client|manifest
brick lint [entry]               # check the layout, bug and security rules
brick events [entry]             # list the dead deliveries, or retry them
brick schedules [entry]          # list the schedules, or make one due now
brick info [entry]               # print the architecture as JSON
```

The [CLI reference](https://www.brickkit.dev/docs/cli) has a page for each command, with its flags, config keys and exit codes.

## Read more

- [Dashboard](https://www.brickkit.dev/docs/dashboard): requests, traces, logs, schedules and workflow runs under `brick dev`, and an MCP server for coding agents.
- [Production dashboard](https://www.brickkit.dev/docs/dashboard/production-dashboard): the same for `brick start`, behind a sign-in.
- [Vite plugin](https://www.brickkit.dev/docs/cli/vite): `brickClient` from `@brickkit/cli/vite` writes the typed client contract while Vite runs.
- [Client](https://www.brickkit.dev/docs/client): how a frontend uses that contract.

To work on the dashboard itself, read `packages/cli/dashboard/README.md` in the [repository](https://github.com/get-brickkit/brick).
