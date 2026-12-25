# Tools and MCP

Docs: `https://www.brickkit.dev/docs/tools-and-mcp.md`, `/docs/dashboard/mcp-for-agents.md`

```ts title="src/notes.ts"
import * as Brick from "@brickkit/core";
import { Context, Effect, Schema } from "effect";

class Actor extends Context.Service<Actor, { id: string }>()("app/Actor") {}
const Authenticated = Brick.Middleware({
  provides: Actor,
  // A demo check. Look up an API key here.
  resolve: ({ request }) =>
    request.headers.get("authorization") === "Bearer demo"
      ? Effect.succeed({ id: "agent" })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
});
const notes = Brick.Service("notes", { middleware: [Authenticated] });

notes.tool({
  name: "searchNotes",
  description: "Find the caller's notes that contain a phrase.",
  annotations: { readOnlyHint: true },
  input: Schema.Struct({ phrase: Schema.String }),
  output: Schema.Array(Schema.String),
  execute: function* ({ input }) {
    return [`${(yield* Actor).id}: a note about ${input.phrase}`];
  },
});

const handler = Brick.createMcpHandler({
  registry: Brick.createMcpRegistry({ services: [notes] }),
  serverInfo: { name: "notes", version: "1.0.0" },
});

// POST /api/mcp
notes.use(
  Brick.ServicePlugin({
    name: "mcp",
    setup: ({ routes }) =>
      routes.endpoint({
        name: "mcp",
        method: "POST",
        path: "/mcp",
        scope: "app",
        handler: ({ request }) => handler(request),
      }),
  }),
);

export default Brick.App({ services: [notes] });
```

- `service.tool({ name, description, input, output, execute })` is not an HTTP action. Set `http: true` only when it needs a route too.
- A tool takes `guard`, `rateLimit`, `audit` and `errors` as an action does. It cannot take files.
- `createMcpRegistry({ services })` lists only tools, never plain actions.
- `createMcpHandler({ registry, serverInfo })` returns a function from a `Request` to an Effect. Mount it with `Brick.ServicePlugin` and `routes.endpoint({ scope: "app", path: "/mcp" })`, as above.
- The handler does no authentication. Each `tools/call` runs the middleware of the tool's service against the MCP request.
- A tool in a service without middleware needs a `guard`, or anyone may call it.
- `dashboard: true` also lists the tool in the dashboard's own MCP. A tool there that must not need the app's sign-in is also `public: true`.
