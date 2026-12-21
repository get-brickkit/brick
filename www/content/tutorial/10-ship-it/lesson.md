---
title: Before you ship
description: Limit how often a caller can write, so one client cannot flood the app.
---

An API on the internet gets called more often than you plan for. A bug in a client, a script, or a person with a loop can write ten thousand notes before you notice. A rate limit stops that at the door.

`rateLimit` allows at most `max` calls per `windowMs` for each key. A call over the limit answers `429` with the code `RATE_LIMITED` and a `Retry-After` header, and your code does not run. The key is `per: "ip"`, `per: "actor"` for the signed-in caller, or a function that computes one.

A `crud` resource takes `rateLimit` too. A map from operation name limits only the operations it names:

```ts
rateLimit: { create: { per: "actor", max: 3, windowMs: 60_000 } },
```

Brick counts calls in a key-value storage. In production that is a shared one such as Redis, so every process counts together. In the tutorial, memory is enough: `Brick.Storage({ driver: memory() })`, given to `Brick.App()` as `storage`.

## Assignment

1. In `src/notes.ts`, limit `create` on the resource: three calls per minute for each actor.
2. In `src/app.ts`, give `Brick.App()` a `storage`: `Brick.Storage({ driver: memory() })`. Import both names from `@brickkit/core`.
3. Create four notes as Alice. The fourth answers `429`. Then create one as Bob, with `authorization: Bearer bob-token`, and it works.
