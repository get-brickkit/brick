# Background work and process roles

Docs: `https://www.brickkit.dev/docs/background-tasks.md`, `/docs/process-roles.md`, `/docs/guides/run-api-and-worker-separately.md`

```ts title="src/app.ts"
import * as Brick from "@brickkit/core";
import { Effect } from "effect";

const PollInbox = Brick.background("inbox.poll", Effect.log("polling"), {
  every: "30 seconds",
});

export default Brick.App({
  services: [Brick.Service("mail")],
  layer: PollInbox,
});
```

## Work that starts with the app

- `background(name, effect, { every })` from `@brickkit/core` is a layer. The app's layer is built at `start()` (`serve`, `listen`, `brick start`), so the work starts there.
- With `every`, it runs at a fixed rate and skips the beats that pass while a run is going. It goes on after a failure.
- Without `every`, it runs once, and a failure ends it.
- Each run is a root span `background <name>`. A failure or a defect is logged as the full `Cause`.
- It runs in every `worker` and `all` process. For work that must run once across processes, use a schedule: see `schedules.md`.
- Never write your own `forkScoped` or `setInterval` loop, or a runner in `AsyncLocalStorage`. `background` uses Brick's unref clock, so it does not hold the process open.
- In a test, `TestClock.adjust` moves it.

## Roles

`BRICK_ROLE`, `Brick.App({ role })` or `brick start --role` picks what a process does. `BRICK_ROLE` wins over `role`.

- `api` serves HTTP and records events. It runs no delivery, schedules, workflow recovery or `background`. It still renews and wakes the workflow runs that it holds.
- `worker` runs all of that, and serves no HTTP.
- `all`, the default, does both.
