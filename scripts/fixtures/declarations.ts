// What an app or a library exports, one of each kind. `scripts/declarations.test.ts` emits its declarations.
import * as Brick from "@brickkit/core";
import { files as namedFiles } from "@brickkit/files";
import { schedule, scheduleTable } from "@brickkit/schedules";
import { hmacSignature, webhook } from "@brickkit/webhooks";
import { durable, workflowEngine } from "@brickkit/workflows";
import { TestApp } from "@brickkit/core/testing";
import { pgTable, text as pgText } from "drizzle-orm/pg-core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer, Schema } from "effect";
import { rawSocket, socket } from "@brickkit/sockets";
import { telemetry } from "@brickkit/telemetry";

export class Actor extends Context.Service<Actor, { id: string }>()(
  "app/Actor",
) {}
export class Mailer extends Context.Service<
  Mailer,
  { send: (to: string) => Effect.Effect<void> }
>()("app/Mailer") {}
export class Closed extends Schema.TaggedError<Closed>()(
  "Closed",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

export const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull(),
  title: text("title").notNull(),
  size: integer("size"),
});
export const orders = pgTable("orders", { id: pgText("id").primaryKey() });
export const outbox = Brick.outboxTable("sqlite");
export const schedules = scheduleTable("postgres");
export const audit = Brick.auditTable("sqlite");
export const patches = Brick.patchTable("postgres");

export const database = Brick.Database("notes", {
  sqlite: ":memory:",
  tables: { notes, outbox, audit },
});
export const postgres = Brick.Database("orders", {
  postgres: "postgres://x",
  tables: { orders, schedules, patches },
});
export const hosted = Brick.Database("hosted", {
  engine: "postgres",
  tables: { orders },
});
export const sqliteDb = Brick.PromiseDatabase(database);
export const postgresDb = Brick.PromiseDatabase(postgres);
export const hostedDb = Brick.PromiseDatabase(hosted);
export const written = Effect.flatMap(sqliteDb, (db) =>
  Effect.promise(() => db.insert(notes).values({} as never)),
);

export const Authenticated = Brick.Middleware({
  provides: Actor,
  error: Brick.Unauthorized,
  resolve: () => Effect.succeed({ id: "u" }),
  identity: (actor) => ({ id: actor.id }),
});
export const files = namedFiles("receipts");
export const storage = Brick.Storage({ driver: Brick.memory() });
export const events = Brick.Events;

export const plain = Brick.Service("plain", { database: postgres });
export const service = Brick.Service("notes", {
  database,
  middleware: [Authenticated],
  uses: [Mailer, files],
  events: { made: Schema.Struct({ id: Schema.String }) },
});

export const open = service.action({
  name: "open",
  public: true,
  input: Schema.Struct({}),
  output: Schema.String,
  execute: () => Effect.succeed("x"),
});
export const rename = service.action({
  name: "rename",
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Struct({ id: Schema.String }),
  errors: [Closed],
  guard: () => Effect.void,
  execute: function* ({ input, ctx }) {
    const actor = yield* Actor;
    yield* (yield* Mailer).send(actor.id);
    yield* files.in("a").delete("b");
    yield* ctx.db.select().from(notes);
    if (input.id === "") return yield* new Closed({ message: "Closed" });
    return { id: input.id };
  },
});
export const calls = Effect.all([rename.run({ id: "a" }), open.run({})]);

export const note = service.resource({
  name: "note",
  table: notes,
});
export const archive = note.action({
  name: "archive",
  record: true,
  access: "public",
  input: Schema.Struct({}),
  execute: ({ row }) => Effect.succeed({ title: row.title }),
});
export const retitle = note.command("retitle", {
  access: "public",
  input: Schema.Struct({ title: Schema.String }),
  decide: (_row, input) => ({ set: { title: input.title } }),
});
export const crud = Brick.crud(service, {
  name: "entry",
  table: notes,
  access: "public",
  fields: {
    id: { read: true },
    title: { read: true, create: true, update: true, filter: ["eq"] },
  },
  hooks: { beforeCreate: () => Effect.void },
});
export const live = socket(service, {
  name: "live",
  input: { say: Schema.String },
  output: { said: Schema.String },
  handlers: {
    *say({ input, socket }) {
      yield* socket.emit("room:1", "said", input);
    },
  },
});
export const raw = rawSocket(service, {
  name: "raw",
  message: () => Effect.void,
});
export const lookup = service.tool({
  name: "lookup",
  input: Schema.Struct({}),
  output: Schema.String,
  execute: () => Effect.succeed("x"),
});
export const hook = webhook(plain, {
  name: "hook",
  input: Schema.Struct({}),
  verify: hmacSignature({ secret: "s", header: "x-signature" }),
  execute: () => Effect.succeed({ ok: true }),
});
export const heard = service.listener({
  name: "heard",
  on: "notes.made",
  run: () => Effect.void,
});
export const nightly = schedule(plain, {
  name: "nightly",
  every: "1h",
  run: () => Effect.void,
});

export const plugin = Brick.Plugin({
  name: "@acme/brick-notes",
  tables: ({ table, text }) => ({
    marks: table("marks", { id: text("id").primaryKey() }),
  }),
  service: ({ service }) => {
    const mark = service.action({
      name: "mark",
      public: true,
      execute: () => Effect.succeed(1),
    });
    return { mark };
  },
});
export const resourcePlugin = Brick.Plugin({
  name: "@acme/brick-count",
  resource: ({ routes }) => ({
    count: routes.action({
      name: "count",
      method: "POST",
      path: "/count",
      public: true,
      output: Schema.Number,
      execute: () => Effect.succeed(1),
    }),
  }),
});
export const marked = plain.use(plugin());

export const MailerLive = Layer.succeed(Mailer)({ send: () => Effect.void });
export const poller = Brick.background("poll", Effect.void, {
  every: "1 second",
});
export const engine = workflowEngine(postgres);
export const durably = durable((input: { id: string }) => Effect.log(input.id));
export const traces = telemetry({ otlp: true });
export const app = Brick.App({
  services: [plain, service],
  actions: [rename],
  layer: MailerLive,
  use: [traces],
  storage,
});
export const waiting = Brick.App({ services: [service] });
export const appLayer = Brick.layer(waiting);
export const testLayer = TestApp.layer({
  services: [plain, service],
  layer: MailerLive,
});
export const emitted = Brick.emitEvent("notes.made", { id: "a" });
export const moved = Brick.runInTransaction(database, () => Effect.void);
