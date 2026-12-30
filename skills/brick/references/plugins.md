# Plugins

Docs: `https://www.brickkit.dev/docs/plugins/build-plugin.md`, `/docs/plugins/use-a-plugin.md`, `/docs/plugins/built-in.md`

```ts title="src/activity.ts"
import * as Brick from "@brickkit/core";
import { Config, Effect } from "effect";

export const activity = Brick.Plugin({
  name: "@acme/brick-activity",
  brick: "^0.18.0",
  config: { url: Config.String("ACTIVITY_URL") },
  service: ({ service }) => {
    service.listener({
      name: `activity-${service.name}`,
      on: `${service.name}.*`,
      run: ({ name }) => Effect.log(`Recorded ${name}`),
    });
  },
  app: ({ on, config }) => {
    on("start", function* () {
      yield* Effect.log(`Activity goes to ${yield* config.url}`);
    });
  },
});

const cms = Brick.Service("cms");
cms.use(activity());
```

- `Brick.Plugin` has parts for a `resource`, a `service` and the `app`, plus `options`, `tables`, `events` and `config`. `Brick.ServicePlugin` and `Brick.ResourcePlugin` only add routes.
- Setup must be synchronous. Lifecycle handlers (`on("start")`, `on("stop")`) return Effects.
- The `service` and `resource` parts add listeners with `service.listener`, and schedules with `schedule(service, { ... })` of `@brickkit/schedules`.
- A plugin takes no `deps`. One that needs a client defines its own `Context.Service`, and the app provides it in its layer.
- A plugin's `ctx.db` has SQLite's types on either engine, as its tables do. Its queries need no `Effect.orDie`, and its setup `service` goes to `crud()` without a cast.
- `requires: ["@brickkit/core/crud"]` passes on a resource once `crud()` ran on it.
- A plugin with `events` needs an `outboxTable()` in the host's database. `use()` throws without it.
- The app needs no listener for them: Brick then records nothing. With the role `api` and no listener, schedule or `events` option, `Brick.App()` throws.
- `routes.endpoint` runs behind the service's middleware, unless it is `public: true`.
