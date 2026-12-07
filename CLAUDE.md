# Brick: instructions for coding agents

Read `CONTRIBUTING.md` for setup, package layout and checks. This file holds the rules that keep the two versions of Brick from drifting apart.

## Two versions, one framework

|           | Classic                                                                | Effect                                                                       |
| --------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Packages  | `packages/core` (`@brickkit/core`), `packages/crud` (`@brickkit/crud`) | `packages/effect` (`@brickkit/effect`, CRUD in `src/crud`)                   |
| Runtime   | Elysia, TypeBox, drizzle-orm 0.45                                      | `effect` 4.x and drizzle-orm 1.0 rc Effect drivers only                      |
| Callbacks | value, Promise or Effect                                               | Effect                                                                       |
| Status    | default; existing apps run on it                                       | the target; apps (CRM, JAM, friends app) migrate to it, then classic retires |

`@brickkit/effect` is a separate package on purpose. Never re-export it from `@brickkit/core` or merge them: core cannot carry drizzle 1.0 and Elysia-free Effect users at once.

## Every feature change goes to both

When you add, change or fix a feature in one version, do the same in the other in the same pull request, unless the user says otherwise:

1. **Behaviour.** Port the change and its tests. The Effect file usually has the same name as the classic one (`packages/core/src/webhook.ts` ↔ `packages/effect/src/webhook.ts`).
2. **The wire stays identical.** That covers routes, methods, query and body input, the success JSON, the error JSON (`name`, `code`, `message`, `status`, `details`, `errors`), the `x-trace-id` and `x-request-id` headers, the socket protocol (`brick.v1`, `$` control frames, close codes), OpenAPI and `/_brick/*`. `@brickkit/core/client` must work against both. `packages/effect/test/wire.test.ts` and `crud-parity.test.ts` check this against what classic core answered, recorded in `packages/effect/test/fixtures/wire`; extend them when the wire changes, and re-record with `bun run --cwd packages/effect record:wire`.
3. **Framework tables keep the same columns in both** (outbox, schedules, audit, workflow state), so apps keep their data when they migrate.
4. **Exports.** `scripts/parity.test.ts` fails when one package gains or loses a public export the other lacks. Port the export, or add it to `packages/effect/parity.json` with the reason. Never edit that file only to make the test pass. Remove a "NOT PORTED YET" entry when you port it.
5. **Docs.**
   - Update the feature's docs page.
   - Update `www/content/docs/(brick)/migrate-to-effect.mdx`: its before/after section and its "Not at parity yet" list.
   - `www/content/docs/(brick)/effect.mdx` covers Effect inside classic core.

If you can only do one side now, say so in the PR and add the gap to `parity.json` and to the guide's "Not at parity yet" list. Never leave it silent.

## Rules for `packages/effect`

- **Runtime imports** come only from `effect`, `drizzle-orm` and Node/Bun builtins. Tests may import `@brickkit/core` to prove wire compatibility.
- **Global `Symbol.for` keys** use the `brickkit.effect.*` namespace. Both packages can load in one process, as in the repo's test run, and a shared key makes them clobber each other. The only keys shared on purpose are the CLI protocol keys in `GLOBAL_SYMBOL`: logs capture and record, dashboard key, events started. Keep those identical in both, and chain rather than overwrite a global function.
- **Verify Effect APIs** against the d.ts in `packages/effect/node_modules/effect` and its `ai-docs`; never write them from memory. Effect 4 differs from 3: `Context.Service`, `effect/Schema`, `effect/http`.
- **Polling loops** use the unref clock and catch defects as well as failures, so one throw never stops them.
- **The agent skill** is `skills/brick/SKILL.md`, and the `@brickkit/effect` build copies it into `dist/skills/brick`. A change to the public Effect API updates it in the same PR.

## Checks

- **`bun run check` must pass from the root before you push.** It runs both versions' tests in one run, and the files that load both packages (such as `packages/effect/test/wire.test.ts`) catch cross-package global clashes that per-package runs miss. Test files run in parallel workers, each file in a fresh global, so a test must not rely on state another file left behind.
- **Docs pages:** `bun run --cwd www docs:check`.
- **Postgres paths:** run the Postgres suites with `TEST_DATABASE_URL` against a local database. CI runs SQLite only.
