# @brickkit/effect design

Brick rebuilt on Effect alone. It reaches feature parity with `@brickkit/core` so the apps that use it (CRM, JAM, others) can migrate one at a time, and later the classic core can be retired.

## Rules

- **Runtime dependencies are `effect` and `drizzle-orm@1.0.0-rc.6` only.** Drivers (`@effect/sql-pg`, `@effect/sql-sqlite-bun`) are optional peers. There is no Elysia, TypeBox or `@brickkit/core` at run time. Tests may use `@brickkit/core/client` to prove wire compatibility.
- **Same names as `@brickkit/core`, Effect inside.** Examples: `defineService`, `service.action`, `brick`, `defineListener`, `defineSchedule`, `crud`, `defineTool`, `service.webhook`, `service.socket`, `rateLimit`. Migrating means swapping TypeBox for Schema and `async` for `Effect.gen`.
- **Callbacks return Effects.** `execute`, `guard`, a middleware's `resolve`, hooks, listener and schedule `run` all return Effects, and they may need the services the app's `layer` provides.
- **Auth is a middleware, as in `HttpApiMiddleware`.** `middleware({ provides, resolve, identity?, error? })` resolves a value from the request once per call and provides it as the app's own `Context.Service` (an `Actor`). A service lists its middleware in order; a later one may read an earlier one's service. Actions read the caller with `yield*`, and the service removes what its middleware provides from the requirements of each handler, but not of `run`. `guard` returns `Effect<void>` and fails (`Unauthorized`, `Forbidden`) to refuse. `public: true` skips the middleware, and a handler of a public action that needs what it provides is a type error. Over HTTP the middleware always resolves from the request; in-process, `run` keeps a value the caller provided by hand or the same middleware provided, and resolves any other (a different middleware under the same tag) again. Brick provides no system actor: jobs and webhooks provide one. There is no `context`, `identity` option, `ctx.user` or `authorize`, and no compat hook: defining one throws. A guard that returns any value is a defect (500), checked in one place for actions, CRUD, sockets and raw sockets.
- **Schemas are `effect/Schema`.** `input` and `output` are Schemas: input is decoded, and output is encoded and checked.
- **Errors.**
  - An error is a `Schema.TaggedError` class with an `httpApiStatus` annotation. An action lists its own in `errors: [AlreadyShipped]` and fails with `return yield* new AlreadyShipped({ message })`.
  - The standard errors are classes too (`BadRequest`, `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `RateLimited`, `InternalServerError`, `ValidationError`) with core's codes and statuses. The wire `code` is the tag in SCREAMING_SNAKE_CASE, or the class's `brickCode`.
  - `execute` may fail only with the declared errors, the standard ones, and Brick's own infrastructure errors (`InfrastructureError`: drizzle's Effect driver errors, `SqlError`, `StorageError`, `StorageUnavailableError`), which answer as a 500 with the generic message and are logged. A branded intersection on the handler's return type rejects anything else, and an `unknown` error channel, with a message that names the fix (`Effect.orDie`).
  - `BrickError` stays for what the framework refuses itself (a body over its limit, an unavailable store).
  - An unknown failure or a defect is a 500 `INTERNAL_SERVER_ERROR`, with the cause logged and not returned.
- **The wire is identical to core.**
  - The same routes: `POST {prefix}/{service}/{action}` by default, `method` and `path` overrides, and `GET` input from the query string.
  - The same success body, and the same error JSON (`WireError`: `name`, `code`, `message`, `status`, `details`, `errors`). Validation failures are `name: "ValidationError"`, 400, with `errors` items `{ path, message }`.
  - The same `x-trace-id` and `x-request-id` echo.
  - The same `/_health`, `/openapi.json`, `/docs` and `/_brick/services`.
  - `@brickkit/core/client` must work against a `@brickkit/effect` app unchanged.
- **HTTP.**
  - Use `effect/http` (HttpRouter, HttpServerRequest, HttpServerResponse) and serve it through `HttpRouter.toWebHandler`, so `app.fetch(request)` is a plain fetch handler. `app.listen(port)` uses `Bun.serve`, and `app.stop()` disposes everything.
  - No platform package.
- **App.**
  - `brick({ services, layer, prefix, title, version, docs, cors, endpoints, events, ... })` returns `{ fetch, handle, listen, stop, endpoint, listEndpoints, definition }`. Without `services` it serves the global registry, which `defineService` fills.
  - A service has no `deps`: what its code uses is a `Context.Service` provided by `layer`, read with `yield*`. A file storage handle names the tenant on each call (`files.in(tenant)`), and `/_brick/files` serves only the storages passed as `brick({ files })`.
  - Apps log with `Effect.log`, and `ctx` has no `logger`. `brick()` installs `brickLogger` in the runtime, so a line prints as `[LEVEL] message`, becomes a span event while a dashboard collects logs, and carries the call's `requestId` and `traceId` as annotations. A logger the app's `layer` provides replaces it.
  - `emitEvent(event, payload)` takes no `ctx`: it reads the running call from the Effect context, and outside a call records in the app's only outbox database, or in that of the service whose name starts the event name.
  - File fields are Schemas (`UploadedFile`, `UploadedFiles`), read from `multipart/form-data` by the server.
  - `definition` matches core's `BrickApp.definition` shape, so the CLI and dashboard can read it.
  - The CLI holds no copy of `effect`, so it knows an Effect app by `architecture()` and `clientContract()` (JSON Schemas of what travels), and reads `events`, `serve`, `shutdown` and `referenceDocuments` as it does core's. `brick db migrate` and `push` open their own connection from the handle's `name` and `connection` (not enumerable, since the URL may hold a password). The dashboard's Workflows view reads `app.workflowRuns()`, a plain reader (`list`, `get`) over the `workflowEngine`'s state rows. Its tracer hears the spans through a `Set` of listeners under `brickkit.effect.telemetry.listeners`.
  - One `ManagedRuntime` per app is built from `layer`, and it is released on `stop`.
- **Database.**
  - Drizzle 1.0 rc Effect drivers: `drizzle-orm/effect-postgres` and `drizzle-orm/effect-sqlite-bun`.
  - `defineDatabase` returns a Layer plus the tables. Queries are Effects.
  - Framework tables (outbox, schedules, audit) use the same columns as core, so a migrating app keeps its data.
  - `defineDatabase` takes core's connection options under the same names: `foreignKeys` and `wal` for SQLite (and it makes the file's folder), `ssl`, `max`, `prepare` for Postgres. `createSQLiteDatabase` and `createPostgresDatabase` are what it is built on. `syncSchema`, `migrateDatabase`, `ensureResourceIndexes` and `ensureSQLiteFts` are Effects. `syncSchema` writes Postgres DDL itself, since the package may import only `effect` and `drizzle-orm`.
- **Parity map.** Each `@brickkit/core` module gets an Effect counterpart, under the same file name where possible:
  - action, service, server and endpoints;
  - errors and protocol;
  - openapi and docs;
  - context, middleware, identity and access;
  - db;
  - crud (in `src/crud`), with its events, `routes` and inline audit;
  - resources, with `action` and `command` (`src/resource.ts`);
  - events (outbox, dispatcher, listeners, catalog, emit, transaction) and schedules (cron, scheduler); a listener or schedule with `workflow: true` runs on the `WorkflowEngine` of the app's layer;
  - webhooks and verifiers;
  - sockets, with the local broker and `redisBroker` (Bun's built-in Redis client);
  - rate-limit;
  - sensitive and audit;
  - tools and MCP;
  - telemetry, using Effect's tracer; `telemetry: { otlp }` also exports each span over OTLP/HTTP (`effect/observability`), under the ids Brick's store holds;
  - workflows, using `effect/workflow`;
  - plugins;
  - testing.
- **Tests.** Port the behaviour from the matching `packages/core/test/*.test.ts`: the same cases, written for this API.
  - The Postgres paths (events, schedules, audit, crud, workflows, `syncSchema`) have `*.postgres.test.ts` suites that run when `TEST_DATABASE_URL` is set. CI sets it, and `requireDatabase` in `test/postgres.ts` fails a suite there instead of skipping it. Start with `TEST_DATABASE_URL=postgresql://localhost:5432/brick_test bun test`.
