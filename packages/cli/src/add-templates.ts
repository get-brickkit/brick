// The source `brick add` writes for each kind, in the 0.17 API. Each template
// takes the names it needs and returns the files of one definition.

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

/** A stub test of a service-level action: it runs the action in a test app. */
export function actionTest(names: Names, service: Owner, stem: string): string {
  return `import { expect, it } from "bun:test";
import { TestApp } from "@brickkit/core/testing";
import { Effect } from "effect";
import { ${service.id} } from "${service.from}";
import { ${names.id} } from "./${stem}.action";

it("${names.id} answers", () =>
  Effect.runPromise(
    ${names.id}.run({}).pipe(
      Effect.map((output) => expect(output).toEqual({ ok: true })),
      Effect.provide(TestApp.layer({ services: [${service.id}] })),
    ),
  ));
`;
}

/** A stub test for an action whose service has middleware: its caller needs an actor the stub cannot know. */
export function pendingTest(names: Names, stem: string, kind: string): string {
  return `import { it } from "bun:test";
import "./${stem}.${kind}";

it.todo("${names.id}: provide the service's actor and call run()");
`;
}

export const templates = {
  service: (names: Names, options: { sqlite: boolean }) =>
    options.sqlite
      ? `import { defineDatabase, defineService } from "@brickkit/core";

const database = defineDatabase({
  sqlite: "./data/${names.name}.db",
  tables: {},
});

export const ${names.id} = defineService("${names.name}", { database });
`
      : `import { defineService } from "@brickkit/core";

export const ${names.id} = defineService("${names.name}");
`,

  action: (
    names: Names,
    service: Owner,
  ) => `import { Effect, Schema } from "effect";
import { ${service.id} } from "${service.from}";

export const ${names.id} = ${service.id}.action({
  name: "${names.id}",
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
  execute: () => Effect.succeed({ ok: true }),
});
`,

  recordAction: (
    names: Names,
    resource: Owner,
  ) => `import { Effect, Schema } from "effect";
import { ${resource.id} } from "${resource.from}";

export const ${names.id} = ${resource.id}.action({
  name: "${names.id}",
  record: true,
  // Replace with { scope } to limit which rows a caller may load.
  access: "public",
  input: Schema.Struct({}),
  output: Schema.Struct({ id: Schema.String }),
  execute: ({ row }) => Effect.succeed({ id: row.id }),
});
`,

  recordActionTest: (
    names: Names,
    service: Owner,
    stem: string,
  ) => `import { expect, it } from "bun:test";
import { syncSchema } from "@brickkit/core";
import { TestApp } from "@brickkit/core/testing";
import { Effect } from "effect";
import { ${service.id} } from "${service.from}";
import { ${names.id} } from "./${stem}.action";

it("${names.id} answers 404 for a row that does not exist", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* syncSchema(${service.id}.database!);
      const error = yield* ${names.id}.run({ id: "missing" }).pipe(Effect.flip);
      expect(error._tag).toBe("NotFound");
    }).pipe(Effect.provide(TestApp.layer({ services: [${service.id}] }))),
  ));
`,

  command: (names: Names, resource: Owner) => `import { Schema } from "effect";
import { ${resource.id} } from "${resource.from}";

export const ${names.id} = ${resource.id}.command("${names.id}", {
  input: Schema.Struct({}),
  output: Schema.Struct({ id: Schema.String }),
  // Replace with { scope } to limit which rows a caller may load.
  access: "public",
  // Return a declared error to reject, or the changes to make.
  decide: () => ({ set: { status: "${names.name}" } }),
});
`,

  commandTest: (
    names: Names,
    stem: string,
  ) => `import { expect, it } from "bun:test";
import { ${names.id} } from "./${stem}.command";

it("${names.id} sets the status", () => {
  const [row, input] = [{}, { id: "1" }] as unknown as Parameters<typeof ${names.id}.decide>;
  expect(${names.id}.decide(row, input)).toEqual({ set: { status: "${names.name}" } });
});
`,

  resource: (
    names: Names,
    service: Owner,
    table: Owner,
  ) => `import { crud } from "@brickkit/core";
import { ${service.id} } from "${service.from}";
import { ${table.id} } from "${table.from}";

export const ${names.id} = ${service.id}.resource({
  name: "${names.name}",
  table: ${table.id},
});

// Denies every call until access names a guard and a scope, or is "public".
crud(${service.id}, {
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
    on: string,
  ) => `import { defineListener } from "@brickkit/core";
import { Effect } from "effect";

export const ${names.id} = defineListener({
  name: "${names.name}",
  on: "${on}",
  // Delivery is at least once: key any write by delivery.deliveryId.
  run: (delivery) => Effect.log("${names.name}", delivery.name, delivery.deliveryId),
});
`,

  schedule: (names: Names) => `import { defineSchedule } from "@brickkit/core";
import { Effect } from "effect";

export const ${names.id} = defineSchedule({
  name: "${names.name}",
  cron: "0 3 * * *",
  timeZone: "UTC",
  run: () => Effect.log("${names.name} ran"),
});
`,

  workflow: (
    names: Names,
  ) => `import { Activity, Workflow } from "@brickkit/core";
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
  ) => `import { Effect, Schema } from "effect";
import { ${service.id} } from "${service.from}";

export const ${names.id} = ${service.id}.socket({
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
  ) => `import { Effect, Schema } from "effect";
import { ${service.id} } from "${service.from}";

export const ${names.id} = ${service.id}.tool({
  name: "${names.id}",
  description: "Say what ${names.id} does, for the agent that reads this.",
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
  execute: () => Effect.succeed({ ok: true }),
});
`,

  webhook: (
    names: Names,
    service: Owner,
    secret: string,
  ) => `import { defineSecret, standardWebhooks } from "@brickkit/core";
import { Effect, Schema } from "effect";
import { ${service.id} } from "${service.from}";

export const ${names.id} = ${service.id}.webhook({
  name: "${names.id}",
  verify: standardWebhooks({
    secret: defineSecret("${secret}"),
  }),
  input: Schema.Struct({ type: Schema.String }),
  execute: function* ({ input, eventId }) {
    yield* Effect.log(\`\${eventId}: \${input.type}\`);
  },
});
`,
};
