// Compile-time checks for the files in a service's `uses`: `bun run typecheck` fails when one regresses.
import { pgTable, text } from "drizzle-orm/pg-core";
import { Context, Effect, Layer, Schema } from "effect";
import type { HttpRouter } from "effect/http";
import * as Brick from "../../core/src";
import type { UsesCheck } from "../../core/src/app-requirements";
import type { ContextOf, RequirementOf } from "../../core/src/plugin-types";
import { assert, type Equal } from "../../core/test/type-assert";
import { schedule } from "@brickkit/schedules";
import { Activity, durable, WorkflowEngine } from "@brickkit/workflows";
import { type FilesIn, files, s3 } from "../src";

type Needs<L> = L extends Layer.Layer<any, any, infer R> ? R : never;

class Mailer extends Context.Service<Mailer, { id: string }>()(
  "types/files/Mailer",
) {}
const receipts = files("receipts");
const exports = files("exports", {
  driver: s3({ local: ".files" }),
});
const avatars = files("avatars");

const orders = Brick.Service("orders", { uses: [receipts, exports] });
const mailing = Brick.Service("mailing", { uses: [Mailer, receipts] });
const plain = Brick.Service("plain");

// ── what a service lists ───────────────────────────────────────────────
orders.action({
  name: "put",
  execute: function* () {
    yield* exports.in("a").delete("b");
    return yield* receipts.in("a").put(new Blob([]));
  },
});
orders.listener({
  name: "remove",
  on: "x",
  run: () => receipts.in("a").delete("b"),
});
schedule(orders, {
  name: "sweep",
  every: "1h",
  run: () => receipts.in("a").delete("b"),
});
mailing.action({
  name: "both",
  execute: function* () {
    yield* Mailer;
    return yield* receipts.in("a").url("b");
  },
});

// ── what it does not ───────────────────────────────────────────────────
orders.action({
  name: "unlisted",
  // @ts-expect-error avatars is not in `uses`
  execute: () => avatars.in("a").put(new Blob([])),
});
orders.action({
  name: "unlisted-generator",
  // @ts-expect-error avatars is not in `uses`
  execute: function* () {
    return yield* avatars.in("a").url("b");
  },
});
orders.listener({
  name: "unlisted",
  on: "x",
  // @ts-expect-error avatars is not in `uses`
  run: () => avatars.in("a").delete("b"),
});
schedule(orders, {
  name: "unlisted",
  every: "1h",
  // @ts-expect-error avatars is not in `uses`
  run: () => avatars.in("a").delete("b"),
});
plain.action({
  name: "none",
  // @ts-expect-error the service has no `uses`, so nothing else is checked
  execute: () => receipts.in("a").put(new Blob([])),
});

// ── what the host places ───────────────────────────────────────────────
const app = Brick.App({ services: [orders] });
assert<
  Equal<
    Needs<ReturnType<typeof Brick.layer<FilesIn<"receipts">>>>,
    HttpRouter.HttpRouter | FilesIn<"receipts">
  >
>();
const hosted = Brick.layer(app);
assert<
  Equal<Needs<typeof hosted>, HttpRouter.HttpRouter | FilesIn<"receipts">>
>();
// @ts-expect-error nothing places the receipts, so the app cannot run by itself
void app.start();
const placed = Brick.App({
  services: [orders],
  layer: Layer.succeed(receipts)(s3({ local: ".files" })),
});
void placed.start();
void Brick.App({
  services: [Brick.Service("own", { uses: [exports] })],
}).start();
const ownHost = Brick.layer(
  Brick.App({ services: [Brick.Service("own-host", { uses: [exports] })] }),
);
void Brick.App({
  services: [Brick.Service("own-layer", { uses: [exports] })],
  layer: Layer.empty,
}).start();

// ── files beside a database without a URL ──────────────────────────────
const invoices = pgTable("invoices", { id: text().primaryKey() });
const books = Brick.Database("books", {
  engine: "postgres",
  tables: { invoices },
});
const billing = Brick.Service("billing", {
  database: books,
  uses: [receipts],
});
const unfiled = Brick.Service("unfiled", { database: books });
// `crud` and plugins take the service all the same.
Brick.crud(billing, {
  name: "invoice",
  table: invoices,
  access: "public",
  fields: { id: { read: true, create: true } },
});
const tagged = Brick.ResourcePlugin<typeof billing, any, { tag: string }>({
  name: "tagged",
  setup: () => ({ tag: "x" }),
});
billing.resource({ name: "tagged", table: invoices }).use(tagged)
  .tag satisfies string;
assert<Equal<ContextOf<typeof billing>, ContextOf<typeof unfiled>>>();
assert<Equal<RequirementOf<typeof billing>, RequirementOf<typeof unfiled>>>();
assert<Equal<[ContextOf<typeof billing>] extends [never] ? 1 : 0, 0>>();

// ── a durable run ──────────────────────────────────────────────────────
const durables = Brick.Service("durables", {
  events: { cancelled: Schema.Struct({ id: Schema.String }) },
  uses: [WorkflowEngine.WorkflowEngine, receipts],
});
const step = Activity.make({ name: "step", execute: Effect.void });
durables.listener({
  name: "files",
  on: durables.events.cancelled,
  run: durable(() => receipts.in("a").delete("b")),
});
schedule(durables, {
  name: "other-files",
  every: "1h",
  // @ts-expect-error avatars is not in `uses`
  run: durable(function* () {
    yield* step;
    yield* avatars.in("a").delete("b");
  }),
});

// ── the error names what to add ────────────────────────────────────────
assert<
  Equal<
    UsesCheck<FilesIn<"avatars"> | Mailer, never, never>,
    {
      readonly "add this to the service's `uses`": FilesIn<"avatars"> | Mailer;
    }
  >
>();
// Files with a driver need nothing of a host, and no `layer` provides them.
assert<Equal<Needs<typeof ownHost>, HttpRouter.HttpRouter>>();
