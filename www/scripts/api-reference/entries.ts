// The entry points the reference covers: one page each. `file` is the source
// the published entry is built from (see each package's tsdown config), and
// `specifier` is what users import. test/api-reference.test.ts checks that this
// list matches every package's `exports`, so a new entry point cannot be missed.
export interface EntryPoint {
  slug: string;
  specifier: string;
  /** Repository-relative source file of the entry. */
  file: string;
  /** The tsconfig that resolves its imports. */
  tsconfig: string;
  description: string;
}

export const ENTRY_POINTS: EntryPoint[] = [
  {
    slug: "core",
    specifier: "@brickkit/core",
    file: "packages/core/src/index.ts",
    tsconfig: "packages/core/tsconfig.json",
    description:
      "Services, actions, CRUD, tools, resources, databases, events, secrets, the HTTP runtime, and the typed contract of a Brick application.",
  },
  {
    slug: "core-client",
    specifier: "@brickkit/core/client",
    file: "packages/core/src/client/index.ts",
    tsconfig: "packages/core/tsconfig.json",
    description:
      "The typed HTTP client a frontend uses to call a Brick application, typed by its generated contract.",
  },
  {
    slug: "core-tanstack-query",
    specifier: "@brickkit/core/tanstack-query",
    file: "packages/core/src/client/tanstack-query.ts",
    tsconfig: "packages/core/tsconfig.json",
    description:
      "TanStack Query options and keys for the typed client's actions.",
  },
  {
    slug: "core-host",
    specifier: "@brickkit/core/host",
    file: "packages/core/src/host.ts",
    tsconfig: "packages/core/tsconfig.json",
    description:
      "What a platform adapter needs of a Brick app that runs as a layer: hooks around recorded events, and the services of a platform event.",
  },
  {
    slug: "core-testing",
    specifier: "@brickkit/core/testing",
    file: "packages/core/src/testing.ts",
    tsconfig: "packages/core/tsconfig.json",
    description:
      "TestApp: an app per test, as a layer, with a fetch handler and a cleanup.",
  },
  {
    slug: "core-node",
    specifier: "@brickkit/core/node",
    file: "packages/core/src/node-entry.ts",
    tsconfig: "packages/core/tsconfig.json",
    description: "createServer: a node:http server of an app, for a host.",
  },
  {
    slug: "alchemy-cloudflare",
    specifier: "@brickkit/alchemy/cloudflare",
    file: "packages/alchemy/src/cloudflare/index.ts",
    tsconfig: "packages/alchemy/tsconfig.json",
    description: "Runs a Brick app on Cloudflare through Alchemy.",
  },
  {
    slug: "files",
    specifier: "@brickkit/files",
    file: "packages/files/src/index.ts",
    tsconfig: "packages/files/tsconfig.json",
    description:
      "Files per tenant: files, s3, signed links, and what put and url take.",
  },
  {
    slug: "schedules",
    specifier: "@brickkit/schedules",
    file: "packages/schedules/src/index.ts",
    tsconfig: "packages/schedules/tsconfig.json",
    description:
      "Schedules: schedule, scheduleTable, cron expressions and intervals.",
  },
  {
    slug: "sockets",
    specifier: "@brickkit/sockets",
    file: "packages/sockets/src/index.ts",
    tsconfig: "packages/sockets/tsconfig.json",
    description:
      "WebSockets: socket, rawSocket, SocketDenied, and the local and Redis brokers.",
  },
  {
    slug: "telemetry",
    specifier: "@brickkit/telemetry",
    file: "packages/telemetry/src/index.ts",
    tsconfig: "packages/telemetry/tsconfig.json",
    description:
      "Traces over OTLP: telemetry(), which records the spans of an app and sends them to an OpenTelemetry backend.",
  },
  {
    slug: "webhooks",
    specifier: "@brickkit/webhooks",
    file: "packages/webhooks/src/index.ts",
    tsconfig: "packages/webhooks/tsconfig.json",
    description:
      "Webhooks: webhook, and the verifiers for HMAC, Standard Webhooks, Stripe and Twilio signatures.",
  },
  {
    slug: "workflows",
    specifier: "@brickkit/workflows",
    file: "packages/workflows/src/index.ts",
    tsconfig: "packages/workflows/tsconfig.json",
    description:
      "Durable workflows: durable, workflowEngine, and the workflow parts of Effect.",
  },
  {
    slug: "cli",
    specifier: "@brickkit/cli",
    file: "packages/cli/src/index.ts",
    tsconfig: "packages/cli/tsconfig.build.json",
    description:
      "The brick command's building blocks: the dev and production servers, contract generation, and the OpenAPI pages.",
  },
  {
    slug: "cli-config",
    specifier: "@brickkit/cli/config",
    file: "packages/cli/src/config.ts",
    tsconfig: "packages/cli/tsconfig.build.json",
    description:
      "Define and validate brick.config.ts, resolve project paths, and apply CLI flag defaults.",
  },
  {
    slug: "cli-production-dashboard",
    specifier: "@brickkit/cli/production-dashboard",
    file: "packages/cli/src/production-dashboard.ts",
    tsconfig: "packages/cli/tsconfig.build.json",
    description:
      "Serve the production dashboard with bearer authentication and database access controls.",
  },
  {
    slug: "cli-dashboard",
    specifier: "@brickkit/cli/dashboard",
    file: "packages/cli/dashboard/kit.ts",
    tsconfig: "packages/cli/dashboard/tsconfig.json",
    description:
      "defineDashboard, the UI kit and the data hooks for a dashboard extension.",
  },
  {
    slug: "cli-vite",
    specifier: "@brickkit/cli/vite",
    file: "packages/cli/src/vite.ts",
    tsconfig: "packages/cli/tsconfig.build.json",
    description:
      "The Vite plugin that generates the typed client contract and serves the dashboard.",
  },
  {
    slug: "cli-dev-reporter",
    specifier: "@brickkit/cli/dev-reporter",
    file: "packages/cli/src/dev-reporter.ts",
    tsconfig: "packages/cli/tsconfig.build.json",
    description:
      "Report a worker process's requests to a running dev dashboard.",
  },
  {
    slug: "cli-lint-eslint",
    specifier: "@brickkit/cli/lint/eslint",
    file: "packages/cli/src/lint/eslint.ts",
    tsconfig: "packages/cli/tsconfig.build.json",
    description: "The Brick lint rules as an ESLint flat-config plugin.",
  },
  {
    slug: "cli-lint-oxlint",
    specifier: "@brickkit/cli/lint/oxlint",
    file: "packages/cli/src/lint/oxlint.ts",
    tsconfig: "packages/cli/tsconfig.build.json",
    description:
      "The Brick lint rules as an oxlint JS plugin, and an oxlint config from brick.config.ts.",
  },
];
