// Compile-time checks for what a `guard` returns: `bun run typecheck` fails when one regresses.
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Schema } from "effect";
import * as Brick from "../src";
import {
  rawSocket as declareRaw,
  socket as declareSocket,
} from "../../sockets/src";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};

class Roles extends Context.Service<
  Roles,
  { isAdmin: Effect.Effect<boolean> }
>()("test/Roles") {}
class Locked extends Schema.TaggedError<Locked>()(
  "Locked",
  { message: Schema.String },
  { httpApiStatus: 423 },
) {}

const posts = sqliteTable("guard_posts", {
  id: integer("id").primaryKey(),
  title: text("title").notNull(),
});
const database = Brick.Database("guard-types", {
  sqlite: ":memory:",
  tables: { posts },
});
const service = Brick.Service("guard_types", { database });
const post = service.resource({ name: "post", table: posts });
const forbidden = new Brick.Forbidden({ message: "no" });
const execute = () => Effect.void;
const socket = { input: {}, output: {}, handlers: {} };
const rawSocket = { message: () => Effect.void };
const command = { access: "public", decide: () => ({}) } as const;
const crud = { table: posts, fields: { id: { read: true } } } as const;

// ── a value is refused, wherever a guard goes ──────────────────────────
service.action({
  name: "false",
  // @ts-expect-error a guard succeeds with nothing
  guard: () => Effect.succeed(false),
  execute,
});
service.action({
  name: "public",
  public: true,
  // @ts-expect-error a guard succeeds with nothing
  guard: () => Effect.succeed(true),
  execute,
});
service.action({
  name: "service",
  // @ts-expect-error a boolean read from a service is a boolean still
  guard: () => Roles.use((roles) => roles.isAdmin),
  execute,
});
service.action({
  name: "generator",
  // @ts-expect-error a generator's return counts too
  guard: function* () {
    return yield* Effect.succeed(false);
  },
  execute,
});
service.action({
  name: "null",
  // @ts-expect-error null is a value
  guard: () => Effect.succeed(null),
  execute,
});
service.action({
  name: "row",
  // @ts-expect-error so is what the guard looked up
  guard: () => Effect.succeed({ id: 1 }),
  execute,
});
service.tool({
  name: "tool",
  // @ts-expect-error a guard succeeds with nothing
  guard: () => Effect.succeed(false),
  execute,
});
post.action({
  name: "resource",
  // @ts-expect-error a guard succeeds with nothing
  guard: () => Effect.succeed(false),
  execute,
});
post.action({
  name: "record",
  record: true,
  access: "public",
  // @ts-expect-error a guard succeeds with nothing
  guard: () => Effect.succeed(false),
  execute,
});
post.command("command", {
  ...command,
  // @ts-expect-error a guard succeeds with nothing
  guard: () => Effect.succeed(false),
});
Brick.crud(service, {
  ...crud,
  name: "crud",
  // @ts-expect-error a guard succeeds with nothing
  access: { guard: () => Effect.succeed(false) },
});
declareSocket(service, {
  ...socket,
  name: "socket",
  // @ts-expect-error a guard succeeds with nothing
  guard: () => Effect.succeed(false),
});
declareRaw(service, {
  ...rawSocket,
  name: "raw-socket",
  // @ts-expect-error a guard succeeds with nothing
  guard: () => Effect.succeed(false),
});

// Known limit: TypeScript reduces the two branches to `Effect<void>`, so only the run-time check refuses this one.
service.action({
  name: "one-branch",
  guard: ({ ctx }) => (ctx.traceId ? Effect.void : Effect.succeed(false)),
  execute,
});

// ── nothing, undefined and a failure are accepted ──────────────────────
declare const isAdmin: boolean;
const helper: Effect.Effect<void, Brick.Forbidden, Roles> = Effect.void;
const fails: Effect.Effect<never, Brick.Forbidden> = Effect.fail(forbidden);
const nothing: Effect.Effect<undefined> = Effect.succeed(undefined);
const branch = () => (isAdmin ? Effect.void : Effect.fail(forbidden));
const generator = function* () {
  if (!(yield* (yield* Roles).isAdmin)) return yield* forbidden;
};

service.action({ name: "void", guard: () => Effect.void, execute });
service.action({ name: "undefined", guard: () => nothing, execute });
service.action({ name: "fails", guard: () => fails, execute });
service.action({ name: "branch", guard: branch, execute });
service.tool({ name: "tool-ok", guard: () => helper, execute });
post.action({ name: "resource-ok", guard: branch, execute });
post.command("command-ok", { ...command, guard: generator });
post.command("command-fails", { ...command, guard: () => fails });
Brick.crud(service, { ...crud, name: "crud-ok", access: { guard: branch } });
Brick.crud(service, {
  ...crud,
  name: "crud-ok-generator",
  access: {
    guard: function* ({ operation }) {
      if (operation === "delete") return yield* forbidden;
    },
  },
});
declareSocket(service, { ...socket, name: "socket-ok", guard: generator });
declareSocket(service, { ...socket, name: "socket-fails", guard: () => fails });
declareRaw(service, { ...rawSocket, name: "raw-ok", guard: branch });

// A guard may delegate to another, in whichever form that one returns.
type CrudGuard = NonNullable<Brick.CrudAccess["guard"]>;
type SocketGuard = NonNullable<
  Parameters<typeof declareSocket<any, {}, {}>>[1]["guard"]
>;
type RawSocketGuard = NonNullable<Parameters<typeof declareRaw>[1]["guard"]>;
declare const crudGuard: CrudGuard;
declare const socketGuard: SocketGuard;
declare const rawSocketGuard: RawSocketGuard;
const wrapCrud: CrudGuard = function* (args) {
  const result = crudGuard(args);
  if (Effect.isEffect(result)) yield* result;
  else yield* result;
};
const wrapSocket: SocketGuard = function* (args) {
  const result = socketGuard(args);
  if (Effect.isEffect(result)) yield* result;
  else yield* result;
};
const wrapRawSocket: RawSocketGuard = function* (args) {
  const result = rawSocketGuard(args);
  if (Effect.isEffect(result)) yield* result;
  else yield* result;
};
void [wrapCrud, wrapSocket, wrapRawSocket];

// ── errors and requirements are inferred as before ─────────────────────
const plain = Brick.Service("guard_types_plain");
const effectForm = plain.action({
  name: "effect-form",
  guard: () => helper,
  execute,
});
assert<Equal<Effect.Services<ReturnType<typeof effectForm.run>>, Roles>>();
const generatorForm = plain.action({
  name: "generator-form",
  guard: generator,
  execute,
});
assert<Equal<Effect.Services<ReturnType<typeof generatorForm.run>>, Roles>>();
service.action({
  name: "declared",
  errors: [Locked],
  guard: () => Effect.fail(new Locked({ message: "x" })),
  execute,
});
service.action({
  name: "undeclared",
  // @ts-expect-error Locked is not declared
  guard: () => Effect.fail(new Locked({ message: "x" })),
  execute,
});
