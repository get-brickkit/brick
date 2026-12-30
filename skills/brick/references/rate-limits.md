# Rate limits and key-value storage

Docs: `https://www.brickkit.dev/docs/rate-limits.md`, `/docs/files-and-storage.md`

```ts title="src/accounts.ts"
import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";

const accounts = Brick.Service("accounts");

export const signIn = accounts.action({
  name: "signIn",
  public: true,
  input: Schema.Struct({ email: Schema.String, password: Schema.String }),
  output: Schema.Struct({ ok: Schema.Boolean }),
  rateLimit: [
    { per: "ip", max: 20, windowMs: 60_000, whenStorageDown: "reject" },
    {
      per: ({ input }) => input.email.trim().toLowerCase(),
      max: 5,
      windowMs: 15 * 60_000,
    },
  ],
  execute: () => Effect.succeed({ ok: true }),
});

export default Brick.App({
  services: [accounts],
  storage: Brick.Storage({ driver: Brick.redis() }), // memory() for one process
  // Behind a proxy. Without it, every caller has the proxy's address.
  clientIp: ({ request, peer }) => request.headers.get("x-real-ip") ?? peer,
});
```

## The limit

- `rateLimit` takes one limit or a list. Each allows `max` calls per `windowMs` for a key. Every limit in the list applies.
- A call over a limit answers 429 `RATE_LIMITED` with `Retry-After`.
- `per: "ip"` counts by client address. A call without one, such as `run` or the `fetch` of `TestApp`, passes uncounted. A request without one logs a warning once per action or endpoint; `run` logs nothing. An app mounted through `app.fetch` or `app.handle` needs `clientIp`. In a test, set `clientIp: () => "203.0.113.1"`.
- `per` as a function of `{ input, ctx }` returns the key. It sees no actor and no identity.
- Both count before the middleware, so refused calls count too.
- `per: "actor"` counts after the middleware, by the `id` of its `identity`. A caller with no identity counts by IP. It needs a middleware with an `identity`: see `auth.md`.
- Trust a header in `clientIp` only when every request passes through your proxy.
- `crud`, commands and webhooks take `rateLimit` too: see `crud.md` for the map by operation. `brick lint` (`public-rate-limit`) warns about a public action without one.
- A listener takes `rateLimit: { max, windowMs }`, which delays deliveries and refuses none: see `events.md`.

## The storage

- A limit counts in a `storage`: `Brick.Storage({ driver: memory() | redis() })`, on the service or on `Brick.App({ storage })`. Without one, the call fails.
- `redis()` needs Bun.
- `memory()` counts in one process and is lost on a restart. Use `redis()` when several processes serve the app.
- Webhooks remember handled events in the same storage.
- `memory()` follows the Effect `Clock`, so `TestClock.adjust` ends a window in a test. `redis()` follows the Redis server's clock.

## When the storage is down

- `whenStorageDown: "count"` is the default. The limit counts in the memory of each process, so calls go on, but each process counts alone.
- `whenStorageDown: "reject"` refuses the call with 503 `SERVICE_UNAVAILABLE`. Use it where a wrong count does harm, such as sign-in.
- That 503 has `Retry-After: 1`. It is not logged per request and does not reach `onError`.
- `reject` tries the storage again once a second. `count` goes back to it after ten quiet seconds.

## A raw endpoint

- `Brick.App({ endpoints: [{ ..., rateLimit }] })` counts before the middleware and before the body is read. `per: "actor"` is not allowed.
- A `per` function gets `{ input: { params, query }, ctx: { request } }`. The params are decoded and keep their case, so normalize them as the handler does.
- It answers the same 429 as an action. `onRateLimited: ({ retryAfterSeconds, params, query, request }) => new Response(...)` answers in another format, such as a pixel or a redirect.
- `onRateLimited` needs `rateLimit`, and must return a `Response` synchronously. Anything else logs once and answers the 429.
