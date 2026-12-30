// The source `brick add` writes for each kind, in Brick's current API: one template, one file.

export type Dialect = "sqlite" | "postgres";

/** A thing the new file attaches to: its exported name and the import path from the new file. */
export interface Owner {
  id: string;
  from: string;
}

export interface Names {
  /** The definition's name as declared, such as `getSummary` or `send-receipt`. */
  name: string;
  /** The exported constant: `getSummary`, `sendReceipt`. */
  id: string;
}

/** The test app of a stub test: with a storage when the action's rateLimit needs one to count in. */
const testApp = (service: Owner, limited: boolean) =>
  limited
    ? `TestApp.layer({ services: [${service.id}], storage: Brick.Storage({ driver: Brick.memory() }) })`
    : `TestApp.layer({ services: [${service.id}] })`;

/** A stub test of a service-level action: it runs the action in a test app. */
export function actionTest(
  names: Names,
  service: Owner,
  stem: string,
  limited: boolean,
): string {
  return `import { expect, it } from "bun:test";
${limited ? `import * as Brick from "@brickkit/core";\n` : ""}import { TestApp } from "@brickkit/core/testing";
import { Effect } from "effect";
import { ${service.id} } from "${service.from}";
import { ${names.id} } from "./${stem}.action";

it("${names.id} answers", () =>
  Effect.runPromise(
    ${names.id}.run({}).pipe(
      Effect.map((output) => expect(output).toEqual({ ok: true })),
      Effect.provide(${testApp(service, limited)}),
    ),
  ));
`;
}

/** A stub test the generator cannot make pass: a todo that says what to set up and what to assert. */
export function pendingTest(
  names: Names,
  stem: string,
  kind: string,
  todo: string,
): string {
  return `import { it } from "bun:test";
import "./${stem}.${kind}";

it.todo("${names.id}: ${todo}");
`;
}

/** Added to a public action when the app has a storage to count in. */
const RATE_LIMIT = `  rateLimit: [{ per: "ip", max: 60, windowMs: 60_000 }],\n`;
const limit = (limited: boolean) => (limited ? RATE_LIMIT : "");

/** Added to an action of a service with no middleware: `brick lint` asks every such action to say it is open. */
const PUBLIC = `  // Open to anyone: add middleware to the service, or a guard here, and drop public before you deploy.\n  public: true,\n`;
const open = (isOpen: boolean) => (isOpen ? PUBLIC : "");

export const templates = {
  service: (names: Names, options: { sqlite: boolean }) =>
    options.sqlite
      ? `import * as Brick from "@brickkit/core";

const database = Brick.Database("${names.name}", {
  sqlite: "./data/${names.name}.db",
  tables: {},
});

export const ${names.id} = Brick.Service("${names.name}", { database });
`
      : `import * as Brick from "@brickkit/core";

export const ${names.id} = Brick.Service("${names.name}");
`,

  action: (
    names: Names,
    service: Owner,
    access: { open: boolean; limited: boolean },
  ) => `import { Effect, Schema } from "effect";
import { ${service.id} } from "${service.from}";

export const ${names.id} = ${service.id}.action({
  name: "${names.id}",
${open(access.open)}${limit(access.limited)}  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
  execute: () => Effect.succeed({ ok: true }),
});
`,

  recordAction: (
    names: Names,
    resource: Owner,
    limited: boolean,
  ) => `import { Effect, Schema } from "effect";
import { ${resource.id} } from "${resource.from}";

export const ${names.id} = ${resource.id}.action({
  name: "${names.id}",
  record: true,
  // Replace with { scope } to limit which rows a caller may load.
  access: "public",
${limit(limited)}  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
  // \`row\` is the loaded record: ({ row }) => ...
  execute: () => Effect.succeed({ ok: true }),
});
`,

  // The test holds no local: an action may be named `error`, and a constant of that name would shadow it.
  recordActionTest: (
    names: Names,
    service: Owner,
    stem: string,
    limited: boolean,
    missing: string,
  ) => `import { expect, it } from "bun:test";
import * as Brick from "@brickkit/core";
import { TestApp } from "@brickkit/core/testing";
import { Effect } from "effect";
import { ${service.id} } from "${service.from}";
import { ${names.id} } from "./${stem}.action";

it("${names.id} answers 404 for a row that does not exist", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* Brick.syncSchema(${service.id}.database!);
      expect((yield* ${names.id}.run({ id: ${missing} }).pipe(Effect.flip))._tag).toBe("NotFound");
    }).pipe(Effect.provide(${testApp(service, limited)})),
  ));
`,

  command: (
    names: Names,
    resource: Owner,
  ) => `import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";
import { ${resource.id} } from "${resource.from}";

export const ${names.id} = ${resource.id}.command("${names.id}", {
  input: Schema.Struct({}),
  output: Schema.Struct({ id: Schema.Union([Schema.String, Schema.Number]) }),
  // Refuses every call, as crud does until it has an access. Replace the guard with a check of the caller.
  guard: () => Effect.fail(new Brick.Forbidden({ message: "${names.id} needs a guard" })),
  // Any row loads once the guard passes; use { scope } to limit rows per caller.
  access: "public",
  // Return a declared error to reject, or the changes to make: { set: { column: value } }.
  decide: () => ({ set: {} }),
});
`,

  commandTest: (
    names: Names,
    stem: string,
  ) => `import { expect, it } from "bun:test";
import { ${names.id} } from "./${stem}.command";

it("${names.id} changes nothing yet", () => {
  // decide ignores the row for now; pass a real row once it reads one.
  expect(${names.id}.decide({} as Parameters<typeof ${names.id}.decide>[0], { id: "1" })).toEqual({ set: {} });
});
`,

  resource: (
    names: Names,
    service: Owner,
    table: Owner,
  ) => `import * as Brick from "@brickkit/core";
import { ${service.id} } from "${service.from}";
import { ${table.id} } from "${table.from}";

export const ${names.id} = ${service.id}.resource({
  name: "${names.name}",
  table: ${table.id},
});

// Denies every call until access names a guard and a scope, or is "public".
Brick.crud(${service.id}, {
  name: "${names.name}",
  table: ${table.id},
  access: {},
  fields: {
    id: { read: true, filter: ["eq"] },
    name: { read: true, create: true, update: true, sort: true },
    status: { read: true, filter: ["eq"] },
  },
});
`,

  table: (names: Names, dialect: Dialect) => {
    const pg = dialect === "postgres";
    return `import { ${pg ? "pgTable" : "sqliteTable"}, text } from "drizzle-orm/${pg ? "pg" : "sqlite"}-core";

export const ${names.id}Table = ${pg ? "pgTable" : "sqliteTable"}("${names.id}", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull(),
  status: text("status").notNull().default("new"),
});
`;
  },

  listener: (
    names: Names,
    service: Owner,
    on: string,
  ) => `import { Effect } from "effect";
import { ${service.id} } from "${service.from}";

export const ${names.id} = ${service.id}.listener({
  name: "${names.name}",
  on: "${on}",
  // Delivery is at least once: key any write by delivery.deliveryId.
  run: (delivery) => Effect.log("${names.name}", delivery.name, delivery.deliveryId),
});
`,

  schedule: (
    names: Names,
    service: Owner,
  ) => `import { schedule } from "@brickkit/schedules";
import { Effect } from "effect";
import { ${service.id} } from "${service.from}";

export const ${names.id} = schedule(${service.id}, {
  name: "${names.name}",
  cron: "0 3 * * *",
  timeZone: "UTC",
  run: () => Effect.log("${names.name} ran"),
});
`,

  workflow: (
    names: Names,
  ) => `import { Activity, Workflow } from "@brickkit/workflows";
import { Effect, Schema } from "effect";

export const ${names.id} = Workflow.make("${names.id}", {
  payload: { id: Schema.String },
  idempotencyKey: ({ id }) => id,
});

export const ${names.id}Live = ${names.id}.toLayer(({ id }) =>
  Activity.make({
    name: "${names.name}",
    execute: Effect.log("${names.id}", id),
  }),
);
`,

  socket: (
    names: Names,
    service: Owner,
  ) => `import { socket } from "@brickkit/sockets";
import { Effect, Schema } from "effect";
import { ${service.id} } from "${service.from}";

export const ${names.id} = socket(${service.id}, {
  name: "${names.id}",
  input: { ping: Schema.Null },
  output: { pong: Schema.Null },
  // Fail with Forbidden to refuse a connection the middleware let through.
  guard: () => Effect.void,
  // Refuses every room a client asks for; return true for the rooms it may join.
  join: () => Effect.succeed(false),
  handlers: {
    ping: ({ socket }) => socket.send("pong", null),
  },
});
`,

  tool: (
    names: Names,
    service: Owner,
    guarded: boolean,
  ) => `${guarded ? 'import * as Brick from "@brickkit/core";\n' : ""}import { Effect, Schema } from "effect";
import { ${service.id} } from "${service.from}";

export const ${names.id} = ${service.id}.tool({
  name: "${names.id}",
  description: "Say what ${names.id} does, for the agent that reads this.",
${guarded ? `  // Refuses every call, as the service has no middleware and the MCP endpoint does no authentication. Replace it with a check of the caller.\n  guard: () => Effect.fail(new Brick.Forbidden({ message: "${names.id} needs a guard" })),\n` : ""}  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
  execute: () => Effect.succeed({ ok: true }),
});
`,

  webhook: (
    names: Names,
    service: Owner,
    secret: string,
  ) => `import { standardWebhooks, webhook } from "@brickkit/webhooks";
import { Config, Effect, Schema } from "effect";
import { ${service.id} } from "${service.from}";

export const ${names.id} = webhook(${service.id}, {
  name: "${names.id}",
  verify: standardWebhooks({
    secret: Config.Redacted("${secret}"),
  }),
  input: Schema.Struct({ type: Schema.String }),
  execute: function* ({ input, eventId }) {
    yield* Effect.log(\`\${eventId}: \${input.type}\`);
  },
});
`,
};
