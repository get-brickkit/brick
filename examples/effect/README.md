# Effect example

A small uptime checker built on `@brickkit/core`. Every callback returns an [Effect](https://effect.website) (effect@4), and the services they need come from the app's layer.

| Callback                     | What it shows                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `check` action `execute`     | a generator over a `Probe` service, `Effect.catchTag` to record a failed probe as a down check, `NotFound` answering 404             |
| `status` action `execute`    | a query through `ctx.db`                                                                                                             |
| `Admin` middleware           | compares the `x-admin-token` header with the `ADMIN_TOKEN` env secret and provides the answer as a service                           |
| `clearChecks` action `guard` | fails with `Unauthorized` (401) unless the header carries `ADMIN_TOKEN` (a demo gate; a real app verifies a session or signed token) |
| CRUD `url` field `scrub`     | strips credentials, query string and fragment, so tokens never come back on read                                                     |
| `check-all` schedule `run`   | `Effect.forEach` over every monitor, four at a time                                                                                  |

`Probe` is an Effect service. The app provides it once, through `brick({ layer })`, so every callback that needs it gets it. The live layer uses `fetch` with a timeout and two retries; the tests pass a fake layer and use no network.

## Run

```sh
bun install
bun run dev
```

```sh
curl -s localhost:4000/api/uptime/monitor -H 'content-type: application/json' \
  -d '{"name":"Example","url":"https://example.com/?token=secret"}'
curl -s localhost:4000/api/uptime/check -H 'content-type: application/json' -d '{"id":"<id>"}'
```

```sh
bun run test
```

This is an example, not a hosted service: anyone who can reach it can make the server fetch any URL, including internal addresses. Put it behind auth and refuse private addresses before exposing it.
