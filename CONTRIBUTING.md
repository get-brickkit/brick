# Contribute to Brick

This guide gets your first change merged. It covers setup, where code lives, and the checks that must pass.

## Set up

You need the Bun version that `.bun-version` names, or a later one. A local Postgres server is optional: it runs the Postgres suites.

```sh
bun install
```

`bun install` also installs the Lefthook Git hooks. It manages the whole workspace through the root `bun.lock`.

A version that more than one package uses is in `catalog` in the root `package.json`. Change it there, and write `"catalog:"` in the packages. The `dependencies` and `peerDependencies` of a published package keep a real version, because `npm pack` ships them as written.

## Decide where your change lives

- `packages/core/` is `@brickkit/core`: services, actions, CRUD, events, schedules, workflows, sockets, `Brick.App()` and the testing helpers, all on Effect. Its browser client is in `src/client`, published as `@brickkit/core/client` and `@brickkit/core/tanstack-query`. Its design decisions are in `packages/core/DESIGN.md`.
- `packages/cli/` is `@brickkit/cli`, the `brick` binary. Details live in `packages/cli/README.md`.
- `packages/alchemy/` is `@brickkit/alchemy`: it runs an app on Cloudflare through Alchemy. `@brickkit/core` never imports Alchemy, which is a beta; what an adapter needs of core is in `@brickkit/core/host`.
- `www/` is the docs site. Content lives in `www/content/docs`. The agent skill lives in `skills/brick`: `SKILL.md`, and one file per topic in `references/`.
- `examples/<name>/` holds example apps that use the workspace packages, so no npm publish is needed to try a framework change. `bun scripts/check-examples.ts` lints, typechecks and tests every one, and runs in `bun run test` and in CI.

## Make a first change

Good starters are labeled `good first issue`.

Keep the change to one package or the site. Do not mix a framework change with a site redesign in one pull request.

## Run the checks

Run the focused command first, then the full gate before you push.

```sh
bun test packages/core
bun run --filter @brickkit/core typecheck
bun run check
```

`bun run check` runs lint, format check, build, typecheck, and tests for the packages and the examples.

For the site, run this from the root:

```sh
bun run check:www
```

The Postgres suites (`*.postgres.test.ts`) skip unless `TEST_DATABASE_URL` points at a database. They write to the database, so use a dedicated one:

```sh
TEST_DATABASE_URL=postgres://localhost:5432/brick_test bun test packages/core
```

`REDIS_URL` does the same for the Redis socket broker tests. CI sets both and fails a suite that would skip.

Format with `bun run format` from the package directory or the root. Shared config lives in `.oxlintrc.json` and `.oxfmtrc.json`. Generated files and build output are excluded.

## Test the wire

`packages/core/test/fixtures/wire` holds what Brick 0.16 answered: routes, JSON, headers and socket frames. `wire.test.ts`, `crud-wire.test.ts`, `resource-wire.test.ts` and `openapi-wire.test.ts` hold the current code to them, so apps and typed clients written for 0.16 keep working. Change a fixture only when the wire changes on purpose, and say so in the pull request.

## Know what the hooks run

The hooks are defined in `lefthook.yml` and run on pre-commit. They check whitespace, lint and format on the staged files, which takes a few seconds. They do not build, typecheck or test: run `bun run check` once before you push, and `bun run check:www` too when site files change. There is no pre-push hook. CI runs all of it on the pull request.

## Send the pull request

- Describe what changes and how you verified it. Link the run output or the command you used.
- If users notice the change, add it to "Unreleased" in `CHANGELOG.md`. The "Changelog" part of `CLAUDE.md` says how.
- Your GitHub name goes into the changelog, with a link to your profile and your picture on brickkit.dev/changelog. This also counts when you report a bug, review or give an idea. If you do not want that, say so in the issue or the pull request, now or later, and we leave you out.
- Keep generated files out of the diff. `_brick/` contract output is ignored by Git.
- Do not run `bun run release`. Releases run from a clean `main` (stable) or `beta` checkout through `scripts/release.ts` and the `publish-npm.yml` workflow. A stable release needs its section in `CHANGELOG.md`: rename `## Unreleased` to `## 0.19.0 (2026-12-31)` first, or the release stops before it publishes. A beta takes "Unreleased" as it stands.
