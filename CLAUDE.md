# Brick: instructions for coding agents

Read `CONTRIBUTING.md` for setup, package layout and checks. This file holds the rules that keep the framework consistent.

Brick is Effect-only. `@brickkit/core` (`packages/core`) is the framework: `effect` 4.x and the drizzle-orm 1.0 rc Effect drivers, with every callback an Effect. `@brickkit/cli` (`packages/cli`) drives it. The Elysia, TypeBox and Workflow SDK versions ended with 0.16, and nothing of them stays: no shims, no re-exports, no aliases for the old API.

## The wire is a contract

Apps and typed clients written for 0.16 keep working, so the wire does not change unless the change is on purpose:

1. **What counts.** Routes, methods, query and body input, the success JSON, the error JSON (`name`, `code`, `message`, `status`, `details`, `errors`), the `x-trace-id` and `x-request-id` headers, the socket protocol (`brick.v1`, `$` control frames, close codes), OpenAPI and `/_brick/*`. `@brickkit/core/client` must work against the server.
2. **How it is held.** `packages/core/test/fixtures/wire` freezes what 0.16 answered, and `wire.test.ts`, `crud-wire.test.ts`, `resource-wire.test.ts` and `openapi-wire.test.ts` compare the code to it. Change a fixture only when the wire changes on purpose, and say so in the pull request.
3. **Framework tables keep their columns** (outbox, schedules, audit, workflow state), so apps keep their data across upgrades.
4. **The browser client stays browser-safe.** The import closure of `src/client` stays inside `src/client` and imports only `@tanstack/query-core` (types). `test/client-closure.test.ts` checks it.

## Rules for `packages/core`

- **Runtime imports** come only from `effect`, `drizzle-orm` and Node/Bun builtins, and `@effect/platform-node`, an optional peer that only `src/platform/node.ts` loads. `Bun` is named only in `src/platform/bun.ts`: `test/platform.test.ts` lists what is left.
- **Global `Symbol.for` keys** use the `brickkit.core.*` namespace, and context keys the `@brickkit/core/*` one. 0.16 used other names (`brickkit.storage.files`, `brick.audit` and so on), so a new key must not reuse one with a different shape. The only keys shared on purpose are the CLI protocol keys in `GLOBAL_SYMBOL`: logs capture and record, dashboard key, events started. Keep those identical, and chain rather than overwrite a global function.
- **Verify Effect APIs** against the d.ts in `packages/core/node_modules/effect` and its `ai-docs`; never write them from memory. Effect 4 differs from 3: `Context.Service`, `effect/Schema`, `effect/http`.
- **Polling loops** use the unref clock and catch defects as well as failures, so one throw never stops them.
- **The agent skill** is the folder `skills/brick`, and the `@brickkit/core` build copies it into `dist/skills/brick`. `SKILL.md` is the short start, and `references/<topic>.md` holds the facts of one topic. A change to the public API updates the reference file of its topic in the same PR. A new reference file needs a row in the table of `SKILL.md`, which stays under 8 KB.

## Changelog

A pull request that users notice adds its entry to "Unreleased" in `CHANGELOG.md`. The section becomes the notes of the release and a part of brickkit.dev/changelog. Read the last few entries first, and match them:

- **Voice.** One bold opening line with a joke for each release. One `###` heading with an emoji for each change, told to "you": what was annoying or broken, then what happens now, with a few lines of code where they say it best. The joke goes around the fact, never in place of it. Numbers are measured.
- **Be plain about danger.** No jokes about security, lost data or steps the reader must take. Link a published advisory and add no detail. Do not describe a security problem that is not released yet: tell the maintainer.
- **Credits.** End each change with the pull request and who did it, as links, and name who reported it or had the idea. Add them to `### Thank you`, with a line of its own for a first-time contributor. Every name comes from a commit, a pull request or an issue. No bots, AI tools, e-mail addresses, private people or companies.
- **A patch released from `main`** gets its section on `beta` too, in the pull request that brings the fix there.
- **`### Before you upgrade`** says what to do, or "Nothing to prepare." Leave out internal work that a reader cannot notice.

## Checks

- **`bun run check` must pass from the root before you push.** It runs the tests of every package in one process, which catches cross-package global clashes that per-package runs miss.
- **Docs pages:** `bun run --cwd www docs:check`.
- **Postgres paths:** run the Postgres suites with `TEST_DATABASE_URL` against a local database. CI sets it and fails a suite that would skip.
