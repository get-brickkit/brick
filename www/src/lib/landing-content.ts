import {
  crudSnippet,
  errorClientSnippet,
  errorSnippet,
  outboxSnippet,
  quoteClientSnippet,
  quoteSnippet,
  socketClientSnippet,
  socketSnippet,
  testSnippet,
  workflowSnippet,
  type LandingSnippet,
} from "./landing-source";

// Every result below was captured from a run of the snippet beside it, on
// `brick dev` or `bun test`, with the port written as 4000 and long paths
// shortened. JSON is pretty-printed, as `curl | jq` shows it.

/** A terminal block. `$ ` starts a command, `# ` a note, anything else is output. */
export type Terminal = { kind: "terminal"; label?: string; text: string };
export type Shots = {
  kind: "shots";
  shots: {
    id: string;
    label: string;
    alt: string;
    width: number;
    height: number;
  }[];
};
export type Result = Terminal | Shots;

/** A pane of code: a checked snippet, or a shell command the page does not typecheck. */
export type Pane =
  | { kind: "ts"; snippet: LandingSnippet }
  | { kind: "sh"; file: string; code: string };

export interface Demo {
  id: string;
  label: string;
  title: string;
  text: string;
  /** The docs page that explains the section. */
  docs: { label: string; slug: string };
  panes: Pane[];
  results: Result[];
}

const post = (path: string, body: string) =>
  `$ curl -X POST localhost:4000${path} \\\n    -H 'content-type: application/json' \\\n    -d '${body}'`;

export const demos: Demo[] = [
  {
    id: "actions",
    label: "Actions",
    title: "Write an action. Get an endpoint.",
    text: "An action has a name, an input schema and an output schema. Brick checks the input, runs your code and checks the output. The route, the OpenAPI entry and the client method come from the same definition.",
    docs: { label: "Services and actions", slug: "services-and-actions" },
    panes: [
      { kind: "ts", snippet: quoteSnippet },
      { kind: "ts", snippet: quoteClientSnippet },
    ],
    results: [
      {
        kind: "terminal",
        text: `${post("/api/shop/quote", '{"sku":"mug","quantity":2}')}
{ "total": 2400 }

${post("/api/shop/quote", '{"sku":"mug","quantity":0}')}
{
  "name": "ValidationError",
  "code": "VALIDATION_FAILED",
  "message": "Validation failed for action 'quote' input",
  "status": 400,
  "errors": [
    { "path": "/quantity", "message": "Expected a value between 1 and 10" }
  ],
  "requestId": "req_01d46e66-bdf0-4844-b871-3a5ea4d97ffc"
}`,
      },
    ],
  },
  {
    id: "crud",
    label: "Tables",
    title: "Point crud() at a table. Get an API.",
    text: 'crud() turns a Drizzle table into list, get, create, update and delete routes. Each field opts in. A column with no entry is invisible, and a field you did not mark for update cannot change. Access is required and denies by default. "public" is the demo setting: a real app passes a guard and a row scope.',
    docs: { label: "Resources and CRUD", slug: "resources-and-crud" },
    panes: [{ kind: "ts", snippet: crudSnippet }],
    results: [
      {
        kind: "terminal",
        text: `${post("/api/shop/order/query", '{"where":{"field":"item","op":"contains","value":"mug"},"orderBy":[{"field":"total","direction":"desc"}],"limit":2}')}
{
  "items": [
    { "id": "ord_3", "item": "mug", "total": 2400, "status": "paid" },
    { "id": "ord_1", "item": "mug", "total": 1200, "status": "paid" }
  ],
  "limit": 2,
  "offset": 0
}

$ curl -X PATCH localhost:4000/api/shop/order/ord_1 \\
    -H 'content-type: application/json' \\
    -d '{"data":{"total":1}}'
{
  "name": "ValidationError",
  "code": "VALIDATION_FAILED",
  "message": "Validation failed for action 'order.update' input",
  "status": 400,
  "errors": [{ "path": "/data/total", "message": "Unexpected property" }],
  "requestId": "req_8e808ec0-7d74-40c9-8e5b-90221e2e7451"
}`,
      },
    ],
  },
  {
    id: "errors",
    label: "Errors",
    title: "Errors are part of the type.",
    text: "An action lists the errors it can fail with, and the type checker holds execute to that list. The wire answers with the class's status and code. The client sees the codes as a union, so a handler for a case that cannot happen does not compile.",
    docs: { label: "Errors", slug: "errors" },
    panes: [
      { kind: "ts", snippet: errorSnippet },
      { kind: "ts", snippet: errorClientSnippet },
    ],
    results: [
      {
        kind: "terminal",
        text: `${post("/api/shop/ship", '{"id":"ord_1"}')}
{ "status": "shipped" }

${post("/api/shop/ship", '{"id":"ord_1"}')}
{
  "name": "ActionExecutionError",
  "code": "ALREADY_SHIPPED",
  "message": "Already shipped",
  "status": 409,
  "details": { "orderId": "ord_1" },
  "requestId": "req_a754e745-91f3-415b-a6b3-b55212a99415"
}

$ bun web/ship.ts
Already shipped`,
      },
    ],
  },
  {
    id: "events",
    label: "Events",
    title: "The row and the event commit together.",
    text: "emitEvent writes the event to an outbox table in the same transaction as the update, and the request returns. A listener runs after the commit. When it fails, Brick tries again with a growing delay, so a crash between the write and the email loses nothing.",
    docs: { label: "Events and listeners", slug: "events-and-listeners" },
    panes: [{ kind: "ts", snippet: outboxSnippet }],
    results: [
      {
        kind: "terminal",
        text: `${post("/api/shop/ship", '{"id":"ord_1","email":"ada@example.com"}')}

$ sqlite3 shop.db "select status from orders"
shipped

# The first send times out. The listener is not done.
$ sqlite3 -header -column shop.db \\
    "select listener, status, attempts, last_error from brick_outbox"
  listener    status   attempts   last_error
------------  -------  --------  ------------
send-receipt  pending         1  SMTP timeout

# One second later
  listener     status    attempts  last_error
------------  ---------  --------  ----------
send-receipt  delivered         2`,
      },
    ],
  },
  {
    id: "workflows",
    label: "Workflows",
    title: "Sleep for three days. Survive a restart.",
    text: "A listener with workflow: true is a durable workflow. Each Activity runs once, and DurableClock.sleep saves its wake time in your database. A restart during the three days neither repeats the thank-you nor restarts the wait. A schedule fires once per due time, across processes.",
    docs: { label: "Workflows", slug: "workflows" },
    panes: [{ kind: "ts", snippet: workflowSnippet }],
    results: [
      {
        kind: "shots",
        shots: [
          {
            id: "workflow",
            label: "Workflows",
            alt: "The dashboard's Workflows view: a running follow-up with its finished thanks activity and the wait-3-days clock set to wake three days later.",
            width: 1152,
            height: 830,
          },
        ],
      },
    ],
  },
  {
    id: "realtime",
    label: "Realtime",
    title: "Realtime is a typed room.",
    text: "A socket declares its events with schemas. Clients join rooms, and any action, listener or schedule can emit to one. With after: tx, the emit goes out only if the transaction commits.",
    docs: { label: "WebSockets", slug: "websockets" },
    panes: [
      { kind: "ts", snippet: socketSnippet },
      { kind: "ts", snippet: socketClientSnippet },
    ],
    results: [
      {
        kind: "terminal",
        text: `# Terminal 1
$ bun web/live.ts

# Terminal 2
${post("/api/shop/ship", '{"id":"ord_1"}')}

# Terminal 1
ord_1 shipped`,
      },
    ],
  },
  {
    id: "dashboard",
    label: "Dashboard",
    title: "See every request while you build.",
    text: "brick dev starts a dashboard beside your app. Each request is there with its SQL statements, its log lines and its failures, and so are schedules and workflow runs. The same data is served over MCP, so your agent reads what you see. Set telemetry: true in brick() to record it.",
    docs: { label: "Dashboard", slug: "dashboard" },
    panes: [
      {
        kind: "sh",
        file: "terminal",
        code: `brick dev src/app.ts
# app on http://localhost:4000
# dashboard on http://127.0.0.1:9400

claude mcp add --transport http brick http://127.0.0.1:9400/mcp`,
      },
    ],
    results: [
      {
        kind: "shots",
        shots: [
          {
            id: "requests",
            label: "Requests",
            alt: "The dashboard's Requests view: fourteen requests, five client errors, and a table of each call with its status and duration.",
            width: 1152,
            height: 800,
          },
          {
            id: "trace",
            label: "Trace",
            alt: "The trace of one POST /api/shop/ship: the action, a SQL select and a SQL update, each with its duration.",
            width: 567,
            height: 700,
          },
        ],
      },
    ],
  },
  {
    id: "testing",
    label: "Testing",
    title: "Test with a fake clock.",
    text: "TestApp.layer runs your app and your test on one TestClock. Move the clock and the retry, the schedule or the sleep fires. This test waits one second of app time and finishes in about 150 ms.",
    docs: {
      label: "Test with a fake clock",
      slug: "guides/test-with-a-fake-clock",
    },
    panes: [{ kind: "ts", snippet: testSnippet }],
    results: [
      {
        kind: "terminal",
        text: `$ bun test

 1 pass
 0 fail
 2 expect() calls
Ran 1 test across 1 file. [151.00ms]`,
      },
    ],
  },
  {
    id: "run",
    label: "Deploy",
    title: "Run it anywhere Bun runs.",
    text: "brick build writes one server file that Bun runs, and brick start runs from source. Set BRICK_ROLE to split the process that serves HTTP from the worker that delivers events and runs schedules. They meet in the database. Use SQLite for one process and Postgres for several.",
    docs: { label: "Deploy", slug: "deploy" },
    panes: [
      {
        kind: "sh",
        file: "terminal",
        code: `brick build src/app.ts
bun dist/brick/server.js

BRICK_ROLE=api brick start src/app.ts --port 4000
BRICK_ROLE=worker brick start src/app.ts`,
      },
    ],
    results: [
      {
        kind: "terminal",
        text: `$ brick build src/app.ts
Compiled 1 services / 1 routes
IR: .../dist/brick/brick-ir.json
Run: bun .../dist/brick/server.js

# Process 1: serves HTTP, records events
$ BRICK_ROLE=api brick start src/app.ts --port 4000
🧱 Brick-TS Production Server
   Registered Services: 1
   • shop (1 actions)
     -> POST   /api/shop/ship

⚡ API Gateway running on: http://localhost:4000
🩺 Health check:        http://localhost:4000/_health

# Process 2: no HTTP, delivers events
$ BRICK_ROLE=worker brick start src/app.ts
🧱 Brick-TS Production Server
   Registered Services: 1
   • shop (1 actions)
     -> POST   /api/shop/ship

🛠️ Worker: no HTTP, only the app's background work

# A call to the api process, three seconds later
$ sqlite3 -header -column shop.db \\
    "select listener, status, attempts from brick_outbox"
  listener     status    attempts
------------  ---------  --------
send-receipt  delivered         2`,
      },
    ],
  },
];

/** What the hero shows beside the code. */
export const heroMakes = [
  {
    what: "POST /api/shop/reserve",
    result: `{"reserved":2}, or 409 OUT_OF_STOCK`,
  },
  { what: "/openapi.json", result: "and an API reference at /docs" },
  { what: "api.shop.reserve()", result: "typed from the same schemas" },
  { what: "localhost:9400", result: "requests, traces, logs and MCP" },
];

/** The tools Brick is built on or runs with. */
export const platform = [
  "Bun",
  "Effect",
  "Drizzle",
  "Postgres",
  "SQLite",
  "TanStack Query",
  "Better Auth",
  "MCP",
];

export const agentPrompt = `Help me build a Brick app. Start by reading https://www.brickkit.dev/llms.txt, then https://www.brickkit.dev/docs/tutorial.md, and follow the tutorial's steps.

Schemas come from effect/Schema. Callbacks are generator functions or return Effects. Errors are Schema.TaggedError classes listed in \`errors\`. Read the installed @brickkit/core types before you use an API, and never write Effect code from memory.

1. Install the Brick skill: \`bunx skills add get-brickkit/brick --skill brick\`.
2. Scaffold a Bun project: \`bun add @brickkit/core @effect/sql-sqlite-bun\` and \`bun add -d @brickkit/cli\`. Bun installs effect and drizzle-orm with @brickkit/core.
3. Turn on Brick's lint rules: \`bun add -d oxlint\`, then create brick.config.ts with \`export default defineConfig({ lint: { presets: ["recommended", "layout"] } })\` (\`defineConfig\` comes from "@brickkit/cli/config"). \`recommended\` catches bugs TypeScript misses, such as an Effect that never runs or a record action with no access check. \`layout\` keeps one definition per file in the folders described at https://www.brickkit.dev/docs/project-structure.md.
4. Write one action, run \`bunx brick dev src/app.ts\`, and call it with curl.
5. Connect the dashboard's MCP server: \`claude mcp add --transport http brick http://127.0.0.1:9400/mcp\`. When a call fails, read the error and the trace there before you read code.

Then STOP and ASK ME what I want to build. After each change run \`bunx brick lint\`, \`bunx tsc --noEmit\` and \`bun test\`, and fix what they report before you move on.`;

export const agentResult = `# The agent calls the dashboard's list_requests tool
{
  "source": "memory",
  "total": 3,
  "requests": [
    {
      "time": "2026-12-07T20:11:46.414Z",
      "endpoint": "POST /api/shop/reserve",
      "status": 409,
      "outcome": "client",
      "durationMs": 1.4,
      "service": "shop",
      "action": "reserve",
      "message": "Sold out",
      "traceId": "3cb3ddab9ba33ba343cf20c357eaec70"
    },
    {
      "time": "2026-12-07T20:11:46.402Z",
      "endpoint": "POST /api/shop/reserve",
      "status": 200,
      "outcome": "ok",
      "durationMs": 0.7,
      "service": "shop",
      "action": "reserve",
      "traceId": "1f546ac0e10bfca02037e1b9afbe9b83"
    },
    ...
  ]
}`;
