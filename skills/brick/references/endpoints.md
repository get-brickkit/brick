# Raw endpoints, routes and the front end

Docs: `https://www.brickkit.dev/docs/routes-and-http.md`, `/docs/guides/serve-a-front-end.md`

```ts title="src/app.ts"
import * as Brick from "@brickkit/core";
import { Context, Effect } from "effect";

class Actor extends Context.Service<Actor, { id: string }>()("app/Actor") {}
const Authenticated = Brick.Middleware({
  provides: Actor,
  // A demo check. Look up a session here.
  resolve: ({ request }) =>
    request.headers.get("authorization") === "Bearer demo"
      ? Effect.succeed({ id: "u1" })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
});

export default Brick.App({
  services: [],
  storage: Brick.Storage({ driver: Brick.memory() }),
  endpoints: [
    {
      // Anyone may call this one.
      method: "GET",
      path: "/go/:slug",
      rateLimit: { per: "ip", max: 60, windowMs: 60_000 },
      handler: ({ params }) =>
        Effect.succeed(
          Response.redirect(`https://example.com/${params.slug}`, 302),
        ),
    },
    {
      method: "GET",
      path: "/export.csv",
      middleware: [Authenticated],
      handler: function* () {
        return new Response(`id\n${(yield* Actor).id}\n`, {
          headers: { "content-type": "text/csv" },
        });
      },
    },
  ],
  static: { dir: "./web/dist", spa: true, immutable: "assets" },
});
```

## Who may call a raw endpoint

- **Anyone, unless the endpoint lists `middleware` itself.** The middleware of a service does not protect it, even when the endpoint names that `service`.
- With `middleware: [Authenticated]`, the handler can `yield* Actor`. A refused caller gets the same 401 as from an action, before the body is read.
- Never check the caller by hand in a handler.
- Give a public endpoint a `rateLimit`: see `rate-limits.md`. It has no `per: "actor"`.

## Raw endpoints

- Use one for a redirect, a page or a format that an action cannot answer. Its path is outside the `/api` prefix. It has no schemas and is not in the typed client.
- Set `maxBodyBytes` on one that reads a body. Brick reads the whole body before the handler runs, with no limit unless you set one.
- `streamBody: true` starts the handler before the body has arrived. Read it from `request.body`; `body` is `undefined`. Use it for a large upload with `putStream`: see `files.md`. It does not go with `maxBodyBytes`: cap the stream in the handler. Endpoints of plugins do not have it.
- Under `app.listen`, a `streamBody` request is cut after 60 seconds in which no byte of the body moved. In your own `Bun.serve`, set `idleTimeout`: its default is 10 seconds. A middleware there must not read `request.clone()`.
- An endpoint on `/*` takes only what no other route answers.
- It uses files of `@brickkit/files` that the `uses` of a service of the app lists: see `files.md`.
- A plugin mounts one with `routes.endpoint`: see `plugins.md`. For a signed provider callback, use a webhook: see `webhooks.md`.

## Serve a built front end

- `static: { dir: "./web/dist", spa: true, immutable: "assets" }` serves the folder. Never write a handler that reads files.
- `spa` answers `index.html` for a page that is not a file, and only to a request that accepts `text/html`. A browser that opens a page sends that. Plain `curl` gets a 404, so test with `curl -H "accept: text/html"`.
- `immutable` names the folder with hashed file names.
- A relative `dir` starts at the working folder of the process.
- `brick build` does not include the folder. Ship it beside the output, at the same path.
- API routes always win over a file.
- `static` needs Bun. On Cloudflare, use `/docs/guides/front-end-on-cloudflare.md`.

## Routes follow the owner tree

URL segments are the kebab case of the declared names. For the service `orders` and its resource `order`:

- Service action `getSummary`: `POST /api/orders/get-summary`. `GET` and `DELETE` read the input from the query string.
- CRUD: `POST /api/orders/order/query` (list), `GET|PATCH|DELETE /api/orders/order/:id`, `POST /api/orders/order` (create), and `/find-one`, `/count`, `/exists` and `/bulk-*` under it.
- Resource action `importCsv`: `POST /api/orders/order/import-csv`.
- Record action `archive`: `POST /api/orders/order/:id/archive`.
- Socket `live`: `GET /api/orders/live`.

An explicit `path` on an action, a resource action or a socket is relative to its owner: `path: "/:id/summary"` on `orders` is `/api/orders/:id/summary`. Never repeat the prefix.

These fail at startup:

- Two names in one service that share a URL segment.
- Two actions with the same method and path. Parameter names do not count.
- A resource action named after a CRUD segment, such as `query`, `count`, `findOne` or `list`.

Other options of `Brick.App` for HTTP are `prefix`, `cors`, `onResponse` and `onError`.
