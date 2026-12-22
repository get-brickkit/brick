---
title: Layers and dependencies
description: Give an action a mailer through a layer, so the action asks for it with yield* and a test can swap it.
---

An action that needs something outside its input, such as a mailer or a payment client, does not import it. It asks for it with `yield*`, and the app provides it. The action stays the same in production and in a test, where a fake takes the place of the real one.

You declare the dependency as an Effect service: a key and the shape of its value.

```ts
export class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string, text: string) => Effect.Effect<void> }
>()("notes/Mailer") {}
```

A layer builds the value. `Layer.succeed` wraps a value you already have:

```ts
export const MailerLive = Layer.succeed(Mailer)({
  send: (to, text) => Effect.log(`mail to ${to}: ${text}`),
});
```

This mailer only writes to the log. A real one calls an email API, and `Layer.effect` builds it with an Effect, for example one that reads an API key first.

Give the layer to `Brick.App()` as `layer`. Brick builds it once, when the app starts. An action then reads the mailer as it reads `Actor`:

```ts
execute: function* ({ input }) {
  const mailer = yield* Mailer;
  yield* mailer.send(input.email, `A note was shared with you: ${input.title}`);
  return { sharedWith: input.email };
},
```

When no layer provides `Mailer`, the call that reads it answers `500`, and the console says `Service not found: notes/Mailer`. In a project, list the actions in `Brick.App({ actions: [...] })`, and the type checker reports a missing service before the app runs. A test gives the app another layer, such as a mailer that keeps each mail in an array. [Layers and dependencies](/docs/layers-and-dependencies) and [Testing](/docs/testing) show both.

## Assignment

1. In `src/notes.ts`, make `execute` of `share` a generator: `function* ({ input }) { ... }`. Read `Mailer` with `yield*`, and send the text `A note was shared with you: ` and the title to `input.email`.
2. Send `POST /api/notes/share`. It answers `500`, because nothing provides `Mailer` yet. Read the console.
3. In `src/mailer.ts`, build `MailerLive` with `Layer.succeed`. Its `send` logs `mail to <to>: <text>` with `Effect.log`.
4. In `src/app.ts`, give `MailerLive` to `Brick.App()` as `layer`.
5. Send `POST /api/notes/share` again. It answers `200`, and the mail is in the console.

## Where next

You built a notes API with a service, actions, a database, a resource, sign-in, events, a schedule, documentation, a rate limit, your own errors and a mailer. Everything ran in your browser. To run it on your machine, create a project:

```sh
bunx @brickkit/cli new notes
```

The [written tutorial](/docs/tutorial) builds the same app on your machine in 30 minutes, with `brick dev`, the dashboard, tests and a production build. [Deploy](/docs/deploy) covers where to run it. The tutorial's `:memory:` database becomes a file or a Postgres database, and `syncSchema` becomes [migrations](/docs/migrations).
