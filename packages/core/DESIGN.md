# @brickkit/core design

Brick on Effect alone. Apps and typed clients written for 0.16, which ran on Elysia and TypeBox, keep working against it: the wire is the same.

## Rules

- **Runtime dependencies are `effect` and `drizzle-orm@1.0.0-rc.6` only.** Drivers (`@effect/sql-pg`, `@effect/sql-sqlite-bun`) are optional peers. There is no Elysia, TypeBox or Workflow SDK. The browser client in `src/client` imports nothing from the server.
- **Names kept from 0.16, Effect inside.** Examples: `service.action`, `service.listener`, `crud`, `service.tool`, `webhook(service, ...)` of `@brickkit/webhooks`, `socket(service, ...)` of `@brickkit/sockets`, `rateLimit`.
- **Callbacks return Effects.** `execute`, `guard`, a middleware's `resolve`, hooks, listener and schedule `run` all return Effects, and they may need the services the app's `layer` provides.
- **Auth is a middleware, as in `HttpApiMiddleware`.** `Brick.Middleware({ provides, resolve, identity?, error? })` resolves a value from the request once per call and provides it as the app's own `Context.Service` (an `Actor`). A service lists its middleware in order; a later one may read an earlier one's service. Actions read the caller with `yield*`, and the service removes what its middleware provides from the requirements of each handler, but not of `run`. `guard` returns `Effect<void>` and fails (`Unauthorized`, `Forbidden`) to refuse. `public: true` skips the middleware, and a handler of a public action that needs what it provides is a type error. Over HTTP the middleware always resolves from the request; in-process, `run` keeps a value the caller provided by hand or the same middleware provided, and resolves any other (a different middleware under the same tag) again. Brick provides no system actor: jobs and webhooks provide one. There is no `context`, `identity` option, `ctx.user` or `authorize`, and no compat hook: defining one throws. A guard that returns any value is a defect (500), checked in one place for actions, CRUD, sockets and raw sockets.
- **Schemas are `effect/Schema`.** `input` and `output` are Schemas: input is decoded, and output is encoded and checked.
- **Errors.**
  - An error is a `Schema.TaggedError` class with an `httpApiStatus` annotation. An action lists its own in `errors: [AlreadyShipped]` and fails with `return yield* new AlreadyShipped({ message })`.
  - The standard errors are classes too (`BadRequest`, `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `RateLimited`, `InternalServerError`, `ValidationError`) with 0.16's codes and statuses. The wire `code` is the tag in SCREAMING_SNAKE_CASE, or the class's `brickCode`.
  - `execute` may fail only with the declared errors, the standard ones, and Brick's own infrastructure errors (`InfrastructureError`: drizzle's Effect driver errors, `SqlError`, `StorageError`, `StorageUnavailableError`), which answer as a 500 with the generic message and are logged. A branded intersection on the handler's return type rejects anything else, and an `unknown` error channel, with a message that names the fix (`Effect.orDie`).
  - `BrickError` stays for what the framework refuses itself (a body over its limit, an unavailable store).
  - An unknown failure or a defect is a 500 `INTERNAL_SERVER_ERROR`, with the cause logged and not returned.
- **HTTP.**
  - Use `effect/http` (HttpRouter, HttpServerRequest, HttpServerResponse) and serve it through `HttpRouter.toWebHandler`, so `app.fetch(request)` is a plain fetch handler. `app.listen(port)` uses `Bun.serve`, and `app.stop()` disposes everything.
  - No platform package.
- **App.**
  - `Brick.App({ services, layer, prefix, title, version, docs, cors, endpoints, events, ... })` returns `{ fetch, handle, listen, stop, endpoint, listEndpoints, definition }`. Without `services` it serves the global registry, which `Brick.Service` fills.
  - A service has no `deps`: what its code uses is a `Context.Service` provided by `layer`, read with `yield*`. The files of `@brickkit/files` name the tenant on each call (`files.in(tenant)`), and `/_brick/files` serves only those in the `uses` of the app's services.
  - Apps log with `Effect.log`, and `ctx` has no `logger`. `Brick.App()` installs `brickLogger` in the runtime, so a line prints as `[LEVEL] message`, becomes a span event while a dashboard collects logs, and carries the call's `requestId` and `traceId` as annotations. A logger the app's `layer` provides replaces it.
  - `emitEvent(event, payload)` takes no `ctx`: it reads the running call from the Effect context, and outside a call records in the app's only outbox database, or in that of the service whose name starts the event name.
  - File fields are Schemas (`UploadedFile`, `UploadedFiles`), read from `multipart/form-data` by the server.
  - `definition` is the shape the CLI and dashboard read.
  - The CLI holds no copy of `effect`, so it knows an Effect app by `architecture()` and `clientContract()` (JSON Schemas of what travels), and reads `events`, `serve`, `shutdown` and `referenceDocuments`. `brick db migrate` and `push` open their own connection from the handle's `name` and `connection` (not enumerable, since the URL may hold a password). The dashboard's Workflows view reads `app.workflowRuns()`, a plain reader (`list`, `get`) over the state rows of the `workflowEngine` of `@brickkit/workflows`, which provides it. Its tracer hears the spans through a `Set` of listeners under `brickkit.core.telemetry.listeners`.
  - One `ManagedRuntime` per app is built from `layer`, and it is released on `stop`. `start()` builds it, so a `background(name, effect, { every })` layer (src/background.ts) starts at boot; a layer that fails fails `start()`. The layer is provided the logger, tracer, `ProcessRole` and databases, so a forked loop logs and traces like a request.
  - `role` (`api` | `worker` | `all`, or `BRICK_ROLE`, src/role.ts) is the `ProcessRole` service. `api` makes the events hub behave as `dispatch: false`, makes `background` do nothing, and makes the workflow engine skip taking, backfilling and sweeping runs (it still renews, saves and wakes its own). `stop()` closes the background scope first. `worker` serves no HTTP: `listen` throws and `serve` starts delivery instead.
- **Database.**
  - Drizzle 1.0 rc Effect drivers: `drizzle-orm/effect-postgres` and `drizzle-orm/effect-sqlite-bun`.
  - `Brick.Database` returns a Layer plus the tables. Queries are Effects.
  - Framework tables (outbox, schedules, audit) keep the columns they had in 0.16, so an app keeps its data across the upgrade.
  - `Brick.Database` takes the connection options 0.16 had, under the same names: `foreignKeys` and `wal` for SQLite (and it makes the file's folder), `ssl`, `max`, `prepare` for Postgres. `createSQLiteDatabase` and `createPostgresDatabase` are what it is built on. `syncSchema`, `migrateDatabase`, `ensureResourceIndexes` and `ensureSQLiteFts` are Effects. `syncSchema` writes Postgres DDL itself, since the package may import only `effect` and `drizzle-orm`.
- **Tests.** A module has a `packages/core/test/<module>.test.ts`. The frozen 0.16 answers in `test/fixtures/wire` hold the wire (see `CONTRIBUTING.md`).
