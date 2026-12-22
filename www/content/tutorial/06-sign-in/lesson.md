---
title: Sign callers in
description: Resolve the caller from a token, and let each caller see only their own notes.
---

Brick does not own your users. You declare who the caller is as an Effect service, `Actor`, and a middleware that resolves it from the request. Every action of the service then runs with the caller known.

```ts
export class Actor extends Context.Service<Actor, { readonly id: string }>()(
  "notes/Actor",
) {}
```

The middleware's `resolve` reads the request and returns the actor. When it fails, the call is refused with `401` before any of your code runs. Fail with `Brick.Unauthorized`, the standard error for a caller who is not signed in:

```ts
Effect.fail(new Brick.Unauthorized({ message: "Sign in first" }));
```

Give the middleware to the service, and the service's actions require it. A resource with `access: "public"` skips it. Otherwise `access` has two parts. The `guard` refuses calls. The `scope` returns a SQL condition that every statement of the call carries, so a caller never reaches a row it does not own.

The notes table now has an `ownerId` column. In this tutorial a token is a name: `alice-token` is Alice and `bob-token` is Bob. Send it in the request pane's Headers tab:

```text
authorization: Bearer alice-token
```

## Assignment

1. In `src/auth.ts`, finish `resolve`. Read `request.headers.get("authorization")` and remove the `Bearer ` prefix. Look the token up in `users`. Succeed with `{ id }` for a user, and fail with `Brick.Unauthorized` otherwise.
2. In `src/notes.ts`, give the service `middleware: [Authenticated]`.
3. Replace `access: "public"` with an object. The `guard` is `() => Effect.void`. The `scope` returns `eq(notes.ownerId, actor.id)` for every operation except `create`.
4. Add a `beforeCreate` hook that sets `data.ownerId` to the caller's id, and let callers `read` the `ownerId`.
5. Create a note as Alice, then list the notes as Alice and as Bob. Bob sees none.
