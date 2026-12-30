// Compile-time checks for `schedule(service, config)`: `bun run typecheck` fails when one regresses.
import * as Brick from "@brickkit/core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Config, Context, Effect, type Redacted } from "effect";
import { assert, type Equal } from "../../core/test/type-assert";
import { schedule } from "../src";

class Mailer extends Context.Service<
  Mailer,
  { send: (to: string) => Effect.Effect<void> }
>()("types/Mailer") {}
class Billing extends Context.Service<
  Billing,
  { charge: Effect.Effect<void> }
>()("types/Billing") {}

const notes = sqliteTable("notes", { body: text("body").notNull() });
const database = Brick.Database("listed", {
  tables: { notes },
  sqlite: ":memory:",
});
type Db = Context.Service.Shape<typeof database.Database>;

const mailing = Brick.Service("mailing", {
  database,
  uses: [Mailer],
  config: { key: Config.Redacted("KEY") },
});
const plain = Brick.Service("plain");

// ── ctx and the run ────────────────────────────────────────────────────
schedule(mailing, {
  name: "nightly",
  cron: "0 3 * * *",
  run: ({ ctx, slot, attempt }) => {
    assert<Equal<typeof ctx.db, Db>>();
    assert<Equal<typeof ctx.config.key, Redacted.Redacted<string>>>();
    assert<Equal<typeof attempt, number>>();
    return Effect.asVoid(ctx.db.insert(notes).values({ body: slot }));
  },
});
schedule(mailing, {
  name: "no-request",
  every: "1h",
  // @ts-expect-error ctx is not a request's
  run: ({ ctx }) => Effect.log(ctx.traceId),
});
schedule(plain, {
  name: "no-db",
  every: "1h",
  // @ts-expect-error the service has no database, so ctx has no db
  run: ({ ctx }) => Effect.log(ctx.db),
});

// ── the config's own rules still hold ──────────────────────────────────
// @ts-expect-error a schedule has cron or every, not both
schedule(mailing, {
  name: "both",
  cron: "* * * * *",
  every: "1h",
  run: () => Effect.void,
});
// @ts-expect-error `service.schedule` is gone from the types
void mailing.schedule;

// ── what `uses` lists ──────────────────────────────────────────────────
schedule(mailing, {
  name: "generator",
  every: "1h",
  run: function* ({ slot }) {
    yield* (yield* Mailer).send(slot);
  },
});
schedule(mailing, {
  name: "effect",
  every: "1h",
  run: () => Mailer.use((mailer) => mailer.send("a")),
});
schedule(mailing, {
  name: "missing-generator",
  every: "1h",
  // @ts-expect-error Billing is not in `uses`
  run: function* () {
    yield* (yield* Billing).charge;
  },
});
schedule(mailing, {
  name: "missing-effect",
  every: "1h",
  // @ts-expect-error Billing is not in `uses`
  run: () => Billing.use((billing) => billing.charge),
});
// Without `uses`, a schedule may need nothing.
schedule(plain, {
  name: "no-uses",
  every: "1h",
  // @ts-expect-error the service has no `uses`
  run: function* () {
    yield* Mailer;
  },
});

// ── files ──────────────────────────────────────────────────────────────
const receipts = Brick.Files("receipts");
const invoices = Brick.Files("invoices");
const filing = Brick.Service("filing", { files: [receipts] });
schedule(filing, {
  name: "listed",
  every: "1h",
  run: () => receipts.in("a").delete("b"),
});
schedule(filing, {
  name: "unlisted",
  every: "1h",
  // @ts-expect-error `invoices` is not in `files`
  run: () => invoices.in("a").delete("b"),
});

// ── workflows ──────────────────────────────────────────────────────────
const step = Brick.Activity.make({ name: "step", execute: Effect.void });
const durable = Brick.Service("durable", {
  uses: [Brick.WorkflowEngine.WorkflowEngine],
});
schedule(durable, {
  name: "workflow",
  every: "1h",
  workflow: true,
  run: () => Effect.asVoid(step),
});
// @ts-expect-error only the run of a `workflow: true` schedule has a WorkflowInstance
schedule(durable, {
  name: "not-a-workflow",
  every: "1h",
  run: () => Effect.asVoid(step),
});
