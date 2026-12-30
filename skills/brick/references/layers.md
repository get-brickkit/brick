# Layers, dependencies and configuration

Docs: `https://www.brickkit.dev/docs/layers-and-dependencies.md`, `/docs/configuration-and-secrets.md`

```ts title="src/app.ts"
import * as Brick from "@brickkit/core";
import { Config, Context, Effect, Layer, Redacted, Schema } from "effect";

class Mailer extends Context.Service<
  Mailer,
  { readonly send: (to: string, text: string) => Effect.Effect<void> }
>()("app/Mailer") {}

const mailKey = Config.Redacted("MAIL_KEY");
const MailerLive = Layer.effect(Mailer)(
  Effect.gen(function* () {
    const key = Redacted.value(yield* mailKey);
    return {
      send: (to) => Effect.log(`mail to ${to}`, { signed: key.length > 0 }),
    };
  }),
);

const members = Brick.Service("members", {
  uses: [Mailer],
  config: { from: Config.String("MAIL_FROM") },
});

members.action({
  name: "invite",
  public: true,
  input: Schema.Struct({ email: Schema.String }),
  output: Schema.Struct({ invited: Schema.Boolean }),
  execute: function* ({ input, ctx }) {
    const mailer = yield* Mailer;
    yield* mailer.send(input.email, `You are invited by ${ctx.config.from}`);
    return { invited: true };
  },
});

export default Brick.App({
  services: [members],
  layer: MailerLive,
  config: { mailKey }, // only the layer reads it, so the app lists it
});
```

## Dependencies

- Model a dependency as a `Context.Service` class. Build it in a `Layer` and pass it as `Brick.App({ layer })`. Read it with `yield*` in any callback.
- There is no `deps` and no `useDeps`. A test replaces a service with another layer.
- List what the service's code calls in `uses`. An action, webhook, listener or schedule that needs a service not listed is a type error that names it: "add this to the service's `uses`".
- `Brick.App({ services: [...], layer })` must provide every service in a `uses`. A missing one is a type error, and the app does not start without it. Write `services` as a literal array.
- Do not list the database, what the middleware provides, or Brick's own services.
- Without `uses`, actions and webhooks are checked for files only, and a missing service answers 500 on the call that reads it. Listeners and schedules may then read no service from the layer.
- `Brick.App({ actions: [ship, cancel] })`, a literal array, makes the compiler check `layer` for services without `uses`. The databases, `ProcessRole`, `BackgroundScope`, `storage`, `events` and what the middleware provides need no layer.
- `app.runPromise(effect)` and `app.runFork(effect)` run an Effect outside a request. They accept only an Effect that the layer satisfies.
- The app builds the layer once, at `start()`, and releases it at `stop()`.

## Configuration

- Read configuration with Effect's `Config`, not `process.env`.
- `Brick.Service(name, { config: { stripeKey: Config.Redacted("STRIPE_KEY") } })` gives each handler, guard, listener, schedule, webhook and hook of the service a typed `ctx.config.stripeKey`. `Brick.Plugin({ config })` takes the same.
- A `Config` that only a layer, a middleware or an endpoint reads goes in `Brick.App({ config: { mailKey } })`. The app then checks it at start, and Cloudflare gives it to the Worker, but no handler receives its value.
- `brick lint` (`declared-config`) warns about a `Config` that it is sure is missing from these lists. Do not list one on a service that does not read it.
- These options take a `Config` as it is: `sqlite` and `postgres` of `Database`, a webhook's `secret`, the `url` of `redis()` and `redisBroker()`, and the bucket and credentials of `s3()`. Never `Effect.runSync` it for them.
- `start()`, `serve()` and `listen()` check all of them before the app serves, so `brick dev` and `brick start` do too. One error lists every missing and invalid name, never a value.
- Without a `layer`, the check runs before a database opens. With one, it runs before `migrateDatabase` or `runPatches` applies anything pending, and again after the `layer` is built. Other work in the layer, `syncSchema` included, can run first.
- A `ConfigProvider` in the `layer` goes around the rest: `Layer.provideMerge(migrated, ConfigProvider.layer(...))`. With `Layer.merge`, a pending migration or patch does not see it, and the start fails. With nothing pending, the app logs a warning.
- `Brick.App()`, `brick gen`, `brick build` and `TestApp.layer` do not check.
- Values come from the environment, or from a `ConfigProvider` in the app's `layer`. In a test: `ConfigProvider.layer(ConfigProvider.fromEnvRecord({ STRIPE_KEY: "sk_test" }))`.
