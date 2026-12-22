// Compile-time checks for a service's `files`: `bun run typecheck` fails when one regresses.
import { pgTable, text } from "drizzle-orm/pg-core";
import { Context, Effect, Layer } from "effect";
import type { HttpRouter } from "effect/http";
import * as Brick from "../src";
import type { ContextOf, RequirementOf } from "../src/plugin-types";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};
type Needs<L> = L extends Layer.Layer<any, any, infer R> ? R : never;

class Mailer extends Context.Service<Mailer, { id: string }>()(
  "types/files/Mailer",
) {}
const receipts = Brick.Files("receipts");
const exports = Brick.Files("exports", {
  driver: Brick.s3({ local: ".files" }),
});
const avatars = Brick.Files("avatars");

const orders = Brick.Service("orders", { files: [receipts, exports] });
const mailing = Brick.Service("mailing", { uses: [Mailer], files: [receipts] });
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
orders.schedule({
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
  // @ts-expect-error avatars is not in `files`
  execute: () => avatars.in("a").put(new Blob([])),
});
orders.action({
  name: "unlisted-generator",
  // @ts-expect-error avatars is not in `files`
  execute: function* () {
    return yield* avatars.in("a").url("b");
  },
});
orders.listener({
  name: "unlisted",
  on: "x",
  // @ts-expect-error avatars is not in `files`
  run: () => avatars.in("a").delete("b"),
});
orders.schedule({
  name: "unlisted",
  every: "1h",
  // @ts-expect-error avatars is not in `files`
  run: () => avatars.in("a").delete("b"),
});
plain.action({
  name: "none",
  // @ts-expect-error the service lists no `files`, though `uses` is not checked either
  execute: () => receipts.in("a").put(new Blob([])),
});

// ── what the host places ───────────────────────────────────────────────
const app = Brick.App({ services: [orders] });
assert<
  Equal<
    Needs<ReturnType<typeof Brick.layer<Brick.FilesIn<"receipts">>>>,
    HttpRouter.HttpRouter | Brick.FilesIn<"receipts">
  >
>();
const hosted = Brick.layer(app);
assert<
  Equal<Needs<typeof hosted>, HttpRouter.HttpRouter | Brick.FilesIn<"receipts">>
>();
// @ts-expect-error nothing places the receipts, so the app cannot run by itself
void app.start();
const placed = Brick.App({
  services: [orders],
  layer: Layer.succeed(receipts.Driver)(Brick.s3({ local: ".files" })),
});
void placed.start();
void Brick.App({
  services: [Brick.Service("own", { files: [exports] })],
}).start();

// ── files beside a database without a URL ──────────────────────────────
const invoices = pgTable("invoices", { id: text().primaryKey() });
const books = Brick.Database("books", {
  engine: "postgres",
  tables: { invoices },
});
const billing = Brick.Service("billing", {
  database: books,
  files: [receipts],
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
void Effect.void;
