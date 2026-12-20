---
title: Before you ship
description: Limit how often a caller can write, then take your app to your own machine.
---

An API on the internet gets called more often than you plan for. A bug in a client, a script, or a person with a loop can write ten thousand notes before you notice. A rate limit stops that at the door.

`rateLimit` allows at most `max` calls per `windowMs` for each key. A call over the limit answers `429` with the code `RATE_LIMITED` and a `Retry-After` header, and your code does not run. The key is `per: "ip"`, `per: "actor"` for the signed-in caller, or a function that computes one.

A `crud` resource takes `rateLimit` too. A map from operation name limits only the operations it names:

```ts
rateLimit: { create: { per: "actor", max: 3, windowMs: 60_000 } },
```

Brick counts calls in a key-value storage. In production that is a shared one such as Redis, so every process counts together. In the tutorial, memory is enough: `defineStorage({ driver: memory() })`, given to `brick()` as `storage`.

## Assignment

1. In `src/notes.ts`, limit `create` on the resource: three calls per minute for each actor.
2. In `src/app.ts`, give `brick()` a `storage`: `defineStorage({ driver: memory() })`. Import both names from `@brickkit/core`.
3. Create four notes as Alice. The fourth answers `429`. Then create one as Bob, with `authorization: Bearer bob-token`, and it works.

## Where next

You built a notes API with a service, actions, a database, a resource, sign-in, events, a schedule, documentation and a rate limit. Everything ran in your browser. To run it on your machine, create a project:

```sh
bunx @brickkit/cli new notes
```

The [written tutorial](/docs/tutorial) builds the same app on your machine in 30 minutes, with `brick dev`, the dashboard, tests and a production build. [Deploy](/docs/deploy) covers where to run it. The tutorial's `:memory:` database becomes a file or a Postgres database, and `syncSchema` becomes [migrations](/docs/migrations).
