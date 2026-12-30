# Contribute to Brick

This guide gets your first change merged. It covers setup, where code lives, and the checks that must pass.

## Set up

You need the Bun version that `.bun-version` names, or a later one. A local Postgres server is optional: it runs the Postgres suites.

```sh
bun install
```

`bun install` also installs the Lefthook Git hooks, once: worktrees share them, so a later install leaves them alone. After a change to the hooks in `lefthook.yml`, the next commit updates them. It manages the whole workspace through the root `bun.lock`.

A version that more than one package uses is in `catalog` in the root `package.json`. Change it there, and write `"catalog:"` in the packages. The `dependencies` and `peerDependencies` of a published package keep a real version, because `npm pack` ships them as written.

## Decide where your change lives

- `packages/core/` is `@brickkit/core`: services, actions, CRUD, events, `Brick.App()` and the testing helpers, all on Effect. Its browser client is in `src/client`, published as `@brickkit/core/client` and `@brickkit/core/tanstack-query`. Its design decisions are in `packages/core/DESIGN.md`.
- `packages/files/` is `@brickkit/files`: `files()`, the `s3()` driver, the local driver and the route of its signed links. It builds on `@brickkit/core/part`, and `@brickkit/core` never imports it.
- `packages/workflows/` is `@brickkit/workflows`: `durable()`, the database-backed workflow engine and the reader of its runs. It builds on `@brickkit/core/part`, and `@brickkit/core` never imports it.
- `packages/sockets/` is `@brickkit/sockets`: `socket()`, `rawSocket()`, the server side of the `brick.v1` protocol and the brokers. The browser client and the protocol it shares stay in `@brickkit/core`. It builds on `@brickkit/core/part`, and `@brickkit/core` never imports it.
- `packages/telemetry/` is `@brickkit/telemetry`: `telemetry()`, which sends spans over OTLP. The recorder of spans stays in `@brickkit/core`. It builds on `@brickkit/core/part`, and `@brickkit/core` never imports it.
- `packages/webhooks/` is `@brickkit/webhooks`: `webhook()` and the signature verifiers. It builds on `@brickkit/core/part`, and `@brickkit/core` never imports it.
- `packages/schedules/` is `@brickkit/schedules`: `schedule()`, the cron parser, the scheduler and its table. It builds on `@brickkit/core/part`, and `@brickkit/core` never imports it.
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

To list the files, exports and dependencies that nothing uses, run `bun run unused`. It is not part of `check` or CI. `knip.jsonc` holds its entry points: add a file there when something finds it by its name or path, and no import shows that.

The Postgres suites (`*.postgres.test.ts`) skip unless `TEST_DATABASE_URL` points at a database. They write to the database, so use a dedicated one:

```sh
TEST_DATABASE_URL=postgres://localhost:5432/brick_test bun test packages/core
```

The suites open about 25 connections at once, so a Postgres with the default `max_connections = 100` has room for them and for other programs. Give the pool of a new fixture a small `max`.

`REDIS_URL` does the same for the Redis socket broker tests. CI sets both and fails a suite that would skip.

`packages/core/test/conformance` runs one suite against a server process on Bun and on Node, over the built packages: run `bun run build` first. It takes the `node` on `PATH`, or those of `BRICK_NODES`, paths separated like `PATH`, and names the Node versions that it did not run. Node has to be 22.19 or newer. Its CRUD checks need `TEST_DATABASE_URL`, and create a database of their own. The `node` job of CI runs it on Node 22, 24 and 26.

```sh
BRICK_NODES=/path/to/node22/bin/node:/path/to/node26/bin/node bun test packages/core/test/conformance
```

`packages/cli/test/dashboard-browser.test.ts` opens the dev dashboard in Chrome or Chromium, and skips on a machine that has neither. `BUN_CHROME_PATH` names a browser that it does not find by itself.

Format with `bun run format` from the package directory or the root. The check of the root reads only the files that Git tracks; the pre-commit hook checks a new file. Shared config lives in `.oxlintrc.json` and `.oxfmtrc.json`. Generated files and build output are excluded.

## Test the wire

`packages/core/test/fixtures/wire` holds what Brick 0.16 answered: routes, JSON, headers and socket frames. `wire.test.ts`, `crud-wire.test.ts`, `resource-wire.test.ts` and `openapi-wire.test.ts` hold the current code to them, so apps and typed clients written for 0.16 keep working. Change a fixture only when the wire changes on purpose, and say so in the pull request.

## Know what the hooks run

The hooks are defined in `lefthook.yml` and run on pre-commit. They check whitespace, lint and format on the staged files, which takes a few seconds. They do not build, typecheck or test: run `bun run check` once before you push, and `bun run check:www` too when site files change. There is no pre-push hook. CI runs all of it on the pull request.

## Know what the supply chain checks want

`supply-chain.yml` runs on every pull request, on `main` and `beta`, and once a week. Each check names the file and the reason when it fails.

- **A known hole** of severity high or critical in `bun.lock` fails. Run `bun audit fix`. When no fix exists, add the advisory's id and a reason to `ACCEPTED` in `scripts/ci/audit.ts`.
- **A new version** waits 3 days before it can enter `bun.lock`: `minimumReleaseAge` in `bunfig.toml`. The review also fails on a licence that does not fit and on a package from outside npm. The lists are in `scripts/ci/review-dependencies.ts`.
  A security fix can be younger than that. Add its package to `minimumReleaseAgeExcludes` in `bunfig.toml`, with the id of the advisory in a comment, and remove it again when the version is 3 days old.
- **An install script** of a dependency does not run, because `trustedDependencies` is empty.
- **A made-up key** in a test or a docs page goes in `.gitleaks.toml`, by its value.
- **A real key** counts as stolen from the moment it is pushed. Revoke it first, and tell the maintainer privately. Then take it out of the code. Before the merge, make the branch again without the commit that has it. See below when it is already on `beta` or `main`.
- **A new kind of file** in an npm package goes in `FILES` in `scripts/ci/check-package.ts`.

### Get a revoked key out of the way

The secret scan reads every commit, so a key that is on `beta` or `main` fails every pull request and stops every release, even after a later commit removes it. Those branches keep their history. Once the key is revoked, open a pull request that does two things:

1. Remove the key from the code.
2. Add the `Fingerprint` line that the failed scan prints to a file named `.gitleaksignore` in the root, with a comment that says what the key was for and when it was revoked. It names the commit, the file and the line, so the key is not repeated and the same key anywhere else still fails.

## Send the pull request

- Describe what changes and how you verified it. Link the run output or the command you used.
- If users notice the change, add it to "Unreleased" in `CHANGELOG.md`. The "Changelog" part of `CLAUDE.md` says how.
- Your GitHub name goes into the changelog, with a link to your profile and your picture on brickkit.dev/changelog. This also counts when you report a bug, review or give an idea. If you do not want that, say so in the issue or the pull request, now or later, and we leave you out.
- Keep generated files out of the diff. `_brick/` contract output is ignored by Git.
- Do not run `bun run release`. Releases run from a clean `main` (stable) or `beta` checkout through `scripts/release.ts` and the `publish-npm.yml` workflow, which starts only when CI and the supply chain checks are green for the commit.

## Release

For maintainers. A stable release needs its section in `CHANGELOG.md`. Rename `## Unreleased` to `## 0.19.0 (2026-12-31)`, with the version and the day, and commit it first: a release without its section stops before it publishes. A beta takes "Unreleased" as it stands.

`scripts/release.ts` starts `publish-npm.yml`, which publishes every package from one commit, waits until npm serves all of them, and then pushes the release commit and its tag. Start it when CI is green. It waits for CI, but it stops before it publishes when the branch gets a new commit in the meantime. Then start it again.

When `@brickkit/core` is published and `@brickkit/cli` or `@brickkit/alchemy` fails, open the failed run and choose **Re-run failed jobs**. It publishes the tarballs that this run already checked, and then makes the commit and the tag.

npm needs some minutes before it serves a new package: about 7 for 0.19.0. The run publishes all packages at once. Then the `wait-for-npm` job waits up to 20 minutes for the tarballs. When that time runs out, there is no commit, tag or GitHub release yet. Open the failed run later and choose **Re-run failed jobs**. It waits again and goes on from there. It publishes nothing twice and keeps the version.

Do not start a new release from a newer commit instead. There is no release commit yet, so the new run picks the same version. It skips the package that npm already has and publishes the others from other code.
