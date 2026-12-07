import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { asc, eq, sql } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { Context, Effect, Layer, Logger, ManagedRuntime, Schema } from "effect";
import {
  auditTable,
  defineDatabase,
  defineService,
  defineMiddleware,
  recordAudit,
  syncSchema,
} from "../src";
import {
  cleanupAfterAll,
  messagesOf,
  requireDatabase,
  unique,
  useDatabase,
} from "./postgres";

/** The caller named by `x-session`; none is an anonymous caller, recorded with no actor. */
class Session extends Context.Service<Session, { id: string | null }>()(
  "test/Session",
) {}
const Caller = defineMiddleware({
  provides: Session,
  resolve: ({ request }) =>
    Effect.succeed({ id: request.headers.get("x-session") }),
  identity: ({ id }) => (id ? { id, label: `${id}@x`, tenant: "acme" } : null),
});

const url = requireDatabase("audit.postgres");
const suite = url ? describe : describe.skip;
useDatabase();

const runtimes: { dispose(): Promise<void> }[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
});

const docs = (path: string) =>
  readFileSync(
    new URL(`../../../www/content/docs/(docs)/${path}`, import.meta.url),
    "utf8",
  );

async function setup() {
  const suffix = unique();
  const ordersName = `orders_${suffix}`;
  const auditName = `audit_${suffix}`;
  const orders = pgTable(ordersName, {
    id: text("id").primaryKey(),
    status: text("status").notNull(),
  });
  const auditLog = auditTable("postgres", { name: auditName });
  cleanupAfterAll(
    `drop table if exists "${ordersName}", "${auditName}" cascade`,
  );
  const database = defineDatabase({
    postgres: url!,
    tables: { orders, auditLog },
    max: 5,
  });
  const service = defineService(`shop_${suffix}`, {
    database,
    middleware: [Caller],
  });
  const runtime = ManagedRuntime.make(
    Layer.merge(
      database.layer,
      Layer.effectDiscard(syncSchema(database)).pipe(
        Layer.provide(database.layer),
      ),
    ),
  );
  runtimes.push(runtime);
  const db: any = await runtime.runPromise(database.Database);
  const run = (effect: Effect.Effect<any, any, any>): Promise<any> =>
    runtime.runPromise(effect);
  // The driver prepares a text, so it holds one statement. A script with a
  // function body (`$$`) is split at its blank lines, any other at its `;`.
  const sqlRun = async (text: string): Promise<any[]> => {
    let rows: any[] = [];
    for (const statement of text.includes("$$")
      ? text.split(/\n\s*\n/)
      : text.split(/;\s*(?:\n|$)/))
      if (statement.trim())
        rows = (await run(db.execute(sql.raw(statement)))).rows;
    return rows;
  };
  await sqlRun(`insert into "${ordersName}" values ('o1', 'paid')`);
  return {
    suffix,
    service,
    orders,
    auditLog,
    auditName,
    db,
    run,
    sqlRun,
    rows: (): Promise<any[]> =>
      run(db.select().from(auditLog).orderBy(asc(auditLog.seq))),
    status: async (): Promise<string> =>
      (await sqlRun(`select status from "${ordersName}"`))[0].status,
  };
}

const as = (session?: string) => ({
  request: new Request("http://localhost", {
    headers: session ? { "x-session": session } : {},
  }),
});

/** A logger layer that collects what the call logs, each line as the arguments it was given. */
const spyLogs = (lines: unknown[][]) =>
  Logger.layer([
    Logger.make(({ message }) => {
      lines.push(Array.isArray(message) ? message : [message]);
    }),
  ]);

suite("audit log on Postgres", () => {
  it("records a plain action, and meta as JSON", async () => {
    const made = await setup();
    const act = made.service.action({
      name: "refund",
      input: Schema.Struct({ id: Schema.String }),
      audit: { resource: "order", record: ({ input }) => input.id },
      execute: () => Effect.void,
    });
    const meta = made.service.action({
      name: "annotate",
      execute: ({ ctx }) =>
        recordAudit(ctx, { recordId: 7, meta: { reason: "late", n: 2 } }).pipe(
          Effect.orDie,
        ),
    });
    await made.run(act.run({ id: "o1" }, as("u1")));
    await made.run(meta.run(undefined, as("u1")));
    const [first, second] = await made.rows();
    expect(first).toMatchObject({
      action: "refund",
      resource: "order",
      recordId: "o1",
      actorId: "u1",
      actorLabel: "u1@x",
      tenant: "acme",
      meta: null,
    });
    expect(first.at).toBeInstanceOf(Date);
    expect(Math.abs(first.at.getTime() - Date.now())).toBeLessThan(5000);
    expect(first.traceId).toBeString();
    expect(second).toMatchObject({
      action: "annotate",
      recordId: "7",
      meta: { reason: "late", n: 2 },
    });
  });

  it("recordAudit with tx commits, or rolls back, with the transaction", async () => {
    const made = await setup();
    const make = (fail: boolean) =>
      made.service.action({
        name: fail ? "failing" : "refund",
        execute: ({ ctx }) =>
          ctx.db
            .transaction((tx) =>
              Effect.gen(function* () {
                yield* tx
                  .update(made.orders)
                  .set({ status: "refunded" })
                  .where(eq(made.orders.id, "o1"));
                yield* recordAudit(
                  ctx,
                  { resource: "order", recordId: "o1", meta: { why: "x" } },
                  { tx },
                );
                if (fail)
                  return yield* Effect.fail(
                    new Error("after the audit insert"),
                  );
              }),
            )
            .pipe(Effect.orDie),
      });
    await expect(
      made.run(make(true).run(undefined, as("u1"))),
    ).rejects.toThrow();
    expect(await made.rows()).toEqual([]);
    expect(await made.status()).toBe("paid");
    await made.run(make(false).run(undefined, as("u1")));
    expect(await made.rows()).toEqual([
      expect.objectContaining({ action: "refund", meta: { why: "x" } }),
    ]);
    expect(await made.status()).toBe("refunded");
  });

  it("recordAudit with a tx that rolls back leaves the automatic row to Brick, also for a savepoint", async () => {
    const made = await setup();
    const act = made.service.action({
      name: "refund",
      execute: ({ ctx }) =>
        Effect.gen(function* () {
          yield* ctx.db
            .transaction(() =>
              Effect.gen(function* () {
                yield* ctx.db
                  .transaction((inner: any) =>
                    Effect.gen(function* () {
                      yield* recordAudit(
                        ctx,
                        { recordId: "o1" },
                        { tx: inner },
                      );
                      return yield* Effect.fail("savepoint rolled back");
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            )
            .pipe(Effect.ignore);
          yield* ctx.db
            .transaction((tx) =>
              Effect.gen(function* () {
                yield* recordAudit(ctx, { recordId: "o1" }, { tx });
                return yield* Effect.fail("rolled back");
              }),
            )
            .pipe(Effect.ignore);
        }),
    });
    await made.run(act.run(undefined, as("u1")));
    expect(await made.rows()).toEqual([
      expect.objectContaining({ action: "refund", recordId: null }),
    ]);
  });

  it("does not deadlock when an action, or recordAudit without tx, runs inside a transaction", async () => {
    const made = await setup();
    const inner = made.service.action({
      name: "inner",
      execute: () => Effect.succeed("in"),
    });
    const outer = made.service.action({
      name: "outer",
      execute: ({ ctx }) =>
        ctx.db
          .transaction(() =>
            Effect.gen(function* () {
              yield* inner.run(undefined, ctx);
              yield* recordAudit(ctx, { action: "inside" });
            }),
          )
          .pipe(Effect.orDie),
    });
    await made.run(outer.run(undefined, as("u1")));
    expect((await made.rows()).map((row) => row.action).sort()).toEqual([
      "inner",
      "inside",
      "outer",
    ]);
  });

  it("keeps the result, and logs the row, when the audit insert of a plain action fails", async () => {
    const made = await setup();
    const act = made.service.action({
      name: "act",
      execute: () => Effect.succeed("kept"),
    });
    await made.sqlRun(`drop table "${made.auditName}"`);
    const errors: unknown[][] = [];
    expect(
      await made.run(
        act.run(undefined, as("u1")).pipe(Effect.provide(spyLogs(errors))),
      ),
    ).toBe("kept");
    expect(errors).toHaveLength(1);
  });

  it("records with the grants in the docs, and a plain action leaves no row without USAGE on the sequence", async () => {
    const made = await setup();
    const grants = docs("audit-log.mdx").match(
      /```sql title="Postgres grants"\n([\s\S]*?)```/,
    )?.[1];
    expect(grants).toBeString();
    const role = `app_${made.suffix}`;
    await made.sqlRun(`create role ${role} login password 'pw'`);
    cleanupAfterAll(`drop owned by ${role}`, `drop role if exists ${role}`);
    await made.sqlRun(`grant usage on schema public to ${role}`);
    const asRole = new URL(url!);
    asRole.username = role;
    asRole.password = "pw";
    const restricted = defineDatabase({
      postgres: asRole.toString(),
      max: 2,
      tables: { [made.auditName]: made.auditLog },
    });
    const service = defineService(`role_${made.suffix}`, {
      database: restricted,
      middleware: [
        defineMiddleware({
          provides: Session,
          resolve: () => Effect.succeed({ id: "u1" }),
          identity: ({ id }) => (id ? { id } : null),
        }),
      ],
    });
    const act = service.action({
      name: "act",
      execute: () => Effect.succeed("ok"),
    });
    const runtime = ManagedRuntime.make(restricted.layer);
    runtimes.push(runtime);
    const errors: unknown[][] = [];
    const call = () =>
      runtime.runPromise(
        act
          .run(undefined)
          .pipe(Effect.provide(spyLogs(errors))) as Effect.Effect<
          any,
          any,
          never
        >,
      );

    await made.sqlRun(`grant insert, select on "${made.auditName}" to ${role}`);
    expect(await call()).toBe("ok");
    expect(errors).toHaveLength(1);
    expect(await made.rows()).toEqual([]);

    await made.sqlRun(
      grants!
        .replaceAll("brick_audit_seq_seq", `${made.auditName}_seq_seq`)
        .replaceAll("brick_audit", `"${made.auditName}"`)
        .replaceAll("app_role", role),
    );
    expect(await call()).toBe("ok");
    expect(errors).toHaveLength(1);
    expect(await made.rows()).toEqual([
      expect.objectContaining({ action: "act", actorId: "u1" }),
    ]);
  });

  it("refuses UPDATE, DELETE and TRUNCATE with the trigger in the docs, and still inserts", async () => {
    const made = await setup();
    const trigger = docs("audit-log.mdx").match(
      /```sql title="Postgres"\n([\s\S]*?)```/,
    )?.[1];
    expect(trigger).toBeString();
    await made.sqlRun(trigger!.replaceAll("brick_audit", made.auditName));
    cleanupAfterAll(
      `drop function if exists "${made.auditName}_append_only"() cascade`,
    );
    const act = made.service.action({
      name: "act",
      execute: () => Effect.succeed("ok"),
    });
    await made.run(act.run(undefined, as("u1")));
    await made.run(act.run(undefined, as("u1")));
    for (const statement of [
      `update "${made.auditName}" set actor_id = 'someone-else'`,
      `delete from "${made.auditName}"`,
      `delete from "${made.auditName}" where seq = 1`,
      `truncate "${made.auditName}"`,
    ]) {
      const outcome = await made
        .sqlRun(statement)
        .then(() => "ran", messagesOf);
      expect(outcome).toContain("append-only");
    }
    expect((await made.rows()).map((row) => row.actorId)).toEqual(["u1", "u1"]);
    await made.run(act.run(undefined, as("u1")));
    expect(await made.rows()).toHaveLength(3);
  });
});
