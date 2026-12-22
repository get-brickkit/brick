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

This mailer only writes to the log. A real one calls an email API, and `Layer.effect` builds it with an Effect, for example one that reads an API key from the environment first. [Configuration and secrets](/docs/configuration-and-secrets) shows how an app declares its keys and checks them when it starts.

A service lists what its actions call in `uses`:

```ts
export const notesService = Brick.Service("notes", { uses: [Mailer] });
```

An action then reads the mailer as it reads `Actor`:

```ts
execute: function* ({ input }) {
  const mailer = yield* Mailer;
  yield* mailer.send(input.email, `A note was shared with you: ${input.title}`);
  return { sharedWith: input.email };
},
```

Give the layer to `Brick.App()` as `layer`. Brick builds it once, when the app starts. An app does not start when nothing provides a service in a `uses`, and the error names it. In a project, the type checker reports it first: a layer that misses `Mailer` is a type error, and so is an action that reads a service its `uses` does not list. A test gives the app another layer, such as a mailer that keeps each mail in an array. [Layers and dependencies](/docs/layers-and-dependencies) and [Testing](/docs/testing) show both.

## Assignment

1. In `src/notes.ts`, list `Mailer` in the `uses` of the service. Import it from `./mailer`.
2. Make `execute` of `share` a generator: `function* ({ input }) { ... }`. Read `Mailer` with `yield*`, and send the text `A note was shared with you: ` and the title to `input.email`. The app no longer starts, because nothing provides `notes/Mailer` yet. Read the error.
3. In `src/mailer.ts`, build `MailerLive` with `Layer.succeed`. Its `send` logs `mail to <to>: <text>` with `Effect.log`.
4. In `src/app.ts`, give `MailerLive` to `Brick.App()` as `layer`.
5. Send `POST /api/notes/share`. It answers `200`, and the mail is in the console.

## Where next

You built a notes API with a service, actions, a database, a resource, sign-in, events, a schedule, documentation, a rate limit, your own errors and a mailer. Everything ran in your browser. To run it on your machine, create a project:

```sh
bunx @brickkit/cli new notes
```

The [written tutorial](/docs/tutorial) builds the same app on your machine in 30 minutes, with `brick dev`, the dashboard, tests and a production build. [Deploy](/docs/deploy) covers where to run it. The tutorial's `:memory:` database becomes a file or a Postgres database, and `syncSchema` becomes [migrations](/docs/migrations).
