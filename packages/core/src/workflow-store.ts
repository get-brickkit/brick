import {
  and,
  eq,
  inArray,
  isNull,
  like,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { bigint, pgTable, text as pgText } from "drizzle-orm/pg-core";
import {
  integer,
  sqliteTable,
  text as sqliteText,
} from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import type { DatabaseHandle } from "./db";

/** The table the database-backed workflow engine keeps its state in. It creates it when missing. */
export const WORKFLOW_TABLE = "brick_workflow_state";

/** The columns the engine added to `key` and `value`, with their SQL types. All are NULL on rows an older version wrote. */
const ADDED_COLUMNS = {
  run_id: "text",
  parent_id: "text",
  status: "text",
  owner: "text",
  lease_until: "bigint",
  finished_at: "bigint",
} as const;

/** The Postgres advisory lock key `ensure` holds while it changes the table. */
const ENSURE_LOCK = 7_240_815_302;

/** A run's `status` column: `running` until it ends, then `done` or `failed`. */
export type RunStatus = "running" | "done" | "failed";

/**
 * The run a state row belongs to, from its key: `execution/<workflow>/<id>`
 * (a workflow's name may hold slashes, an id does not), or `<kind>/<id>/...`.
 * `undefined` for a key that belongs to no run.
 */
export function runIdOf(key: string): string | undefined {
  if (key.startsWith("execution/")) return key.slice(key.lastIndexOf("/") + 1);
  const [kind, id] = key.split("/");
  return ["activity", "activity-at", "deferred", "clock", "sleep"].includes(
    kind!,
  )
    ? id
    : undefined;
}

type ExecutionValue = { done?: boolean; result?: string; completedAt?: number };

/** What an execution row written before the engine kept `status` says about the run. */
const legacyStatus = (value: ExecutionValue): RunStatus => {
  if (!value.done) return "running";
  try {
    const exit = JSON.parse(value.result ?? "null")?.exit?._tag;
    return exit === "Failure" ? "failed" : "done";
  } catch {
    return "done";
  }
};

/**
 * The engine's rows: `key` and `value` hold the state, one kind of record per
 * key prefix. An execution's row also carries what the engine asks of a whole
 * run, in columns it can index: `status`, `owner` and `lease_until` (the
 * process that runs it, and until when), and `finished_at`. Every row of a run
 * carries its `run_id`, so retention removes the run in one statement.
 */
export function makeStore(database: DatabaseHandle<any, any, any>, db: any) {
  const postgres = database.engine !== "sqlite";
  const table: any = postgres
    ? pgTable(WORKFLOW_TABLE, {
        key: pgText("key").primaryKey(),
        value: pgText("value").notNull(),
        runId: pgText("run_id"),
        parentId: pgText("parent_id"),
        status: pgText("status"),
        owner: pgText("owner"),
        leaseUntil: bigint("lease_until", { mode: "number" }),
        finishedAt: bigint("finished_at", { mode: "number" }),
      })
    : sqliteTable(WORKFLOW_TABLE, {
        key: sqliteText("key").primaryKey(),
        value: sqliteText("value").notNull(),
        runId: sqliteText("run_id"),
        parentId: sqliteText("parent_id"),
        status: sqliteText("status"),
        owner: sqliteText("owner"),
        leaseUntil: integer("lease_until"),
        finishedAt: integer("finished_at"),
      });
  const dead = <A>(effect: unknown) =>
    Effect.orDie(effect as Effect.Effect<A, unknown>);
  const statement = (text: string, handle = db) =>
    dead<unknown>(
      postgres ? handle.execute(sql.raw(text)) : handle.run(sql.raw(text)),
    );

  /** A run no process holds: no owner, or one whose lease ran out. */
  const free = (now: number) =>
    or(isNull(table.owner), lt(table.leaseUntil, now)) as SQL;
  const unfinished = or(
    isNull(table.status),
    eq(table.status, "running"),
  ) as SQL;

  const columns = (handle = db) =>
    Effect.gen(function* () {
      if (postgres) {
        const found = yield* dead<{ rows: { name: string }[] }>(
          handle.execute(
            sql`select column_name as name from information_schema.columns where table_name = ${WORKFLOW_TABLE} and table_schema = current_schema()`,
          ),
        );
        return new Set(found.rows.map((row) => row.name));
      }
      const found = yield* dead<{ name: string }[]>(
        handle.all(sql.raw(`pragma table_info(${WORKFLOW_TABLE})`)),
      );
      return new Set(found.map((row) => row.name));
    });

  const set = (key: string, value: string) =>
    dead(
      db
        .insert(table)
        .values({ key, value, runId: runIdOf(key) ?? "" })
        .onConflictDoUpdate({ target: table.key, set: { value } }),
    );

  /**
   * Rows an older version wrote have no `run_id`: give each its run, and each
   * execution its status. Cheap when there are none, which is every start but
   * the first after an upgrade (or a process of the old version still running).
   */
  const backfill = () =>
    Effect.gen(function* () {
      for (;;) {
        const rows = yield* dead<{ key: string; value: string }[]>(
          db
            .select({ key: table.key, value: table.value })
            .from(table)
            .where(isNull(table.runId))
            // The same order in every process: two backfilling at once never wait on each other's rows.
            .orderBy(table.key)
            .limit(500),
        );
        if (rows.length === 0) return;
        for (const { key, value } of rows) {
          const execution = key.startsWith("execution/")
            ? (JSON.parse(value) as ExecutionValue)
            : undefined;
          const status = execution && legacyStatus(execution);
          yield* dead(
            db
              .update(table)
              .set({
                runId: runIdOf(key) ?? "",
                ...(status && {
                  status,
                  ...(status !== "running" && {
                    finishedAt: execution!.completedAt ?? Date.now(),
                  }),
                }),
              })
              .where(eq(table.key, key)),
          );
        }
      }
    });

  const upgrade = (handle = db) =>
    Effect.gen(function* () {
      yield* statement(
        `create table if not exists ${WORKFLOW_TABLE} (key text primary key, value text not null, ${Object.entries(
          ADDED_COLUMNS,
        )
          .map(([name, type]) => `${name} ${type}`)
          .join(", ")})`,
        handle,
      );
      const present = yield* columns(handle);
      for (const [name, type] of Object.entries(ADDED_COLUMNS))
        if (!present.has(name))
          // Another process may add it first: a SQLite refusal to add a column twice is not a failure.
          yield* Effect.catchCause(
            statement(
              `alter table ${WORKFLOW_TABLE} add column ${postgres ? "if not exists " : ""}${name} ${type}`,
              handle,
            ),
            () => Effect.void,
          );
      yield* statement(
        `create index if not exists ${WORKFLOW_TABLE}_status on ${WORKFLOW_TABLE} (status, finished_at)`,
        handle,
      );
      yield* statement(
        `create index if not exists ${WORKFLOW_TABLE}_run on ${WORKFLOW_TABLE} (run_id)`,
        handle,
      );
    });

  return {
    /**
     * Make the table, add the columns an older version lacks, index them, and
     * backfill the rows already there. Safe to run from several processes at once:
     * on Postgres they take turns, because concurrent `create ... if not exists`
     * statements still fail with a unique violation on its catalog. Only that
     * part holds the lock: the backfill is batches that commit on their own, so
     * a big legacy table blocks neither other engines nor the rows they write.
     */
    ensure: () =>
      Effect.andThen(
        postgres
          ? (
              db.transaction((tx: any) =>
                Effect.andThen(
                  dead(
                    tx.execute(
                      sql`select pg_advisory_xact_lock(${ENSURE_LOCK})`,
                    ),
                  ),
                  upgrade(tx),
                ),
              ) as Effect.Effect<void>
            ).pipe(Effect.orDie)
          : upgrade(),
        backfill(),
      ),
    /** Give the rows an older version wrote after this process started their run and status, so they are taken, renewed and swept. */
    backfill: backfill(),
    get: (key: string) =>
      dead<{ value: string }[]>(
        db.select().from(table).where(eq(table.key, key)),
      ).pipe(Effect.map((rows) => rows[0]?.value)),
    set,
    list: (prefix: string) =>
      dead<{ key: string; value: string }[]>(
        db
          .select()
          .from(table)
          .where(like(table.key, `${prefix}%`)),
      ).pipe(
        Effect.map((rows) => rows.filter((r) => r.key.startsWith(prefix))),
      ),
    /** Insert a run held by `owner` until `until`, started by the run `parentId`, if any. `false` when the run already has a row. */
    begin: (
      key: string,
      value: string,
      owner: string,
      until: number,
      parentId?: string,
    ) =>
      dead<unknown[]>(
        db
          .insert(table)
          .values({
            key,
            value,
            runId: runIdOf(key) ?? "",
            parentId,
            status: "running",
            owner,
            leaseUntil: until,
          })
          .onConflictDoNothing()
          .returning({ key: table.key }),
      ).pipe(Effect.map((rows) => rows.length > 0)),
    /**
     * Take a run no process holds. `false` when it is finished or another process holds it.
     * A row a process of an older version wrote has no `status` or `run_id` yet: they are set here, or the renewal and the retention would pass it by.
     */
    claim: (key: string, owner: string, now: number, until: number) =>
      dead<unknown[]>(
        db
          .update(table)
          .set({
            owner,
            leaseUntil: until,
            status: "running",
            runId: runIdOf(key) ?? "",
          })
          .where(and(eq(table.key, key), unfinished, free(now)))
          .returning({ key: table.key }),
      ).pipe(Effect.map((rows) => rows.length > 0)),
    /** Extend every lease `owner` holds. Returns the keys it still holds. */
    renew: (owner: string, until: number) =>
      dead<{ key: string }[]>(
        db
          .update(table)
          .set({ leaseUntil: until })
          .where(and(eq(table.owner, owner), eq(table.status, "running")))
          .returning({ key: table.key }),
      ).pipe(Effect.map((rows) => new Set(rows.map((row) => row.key)))),
    /** Let go of every lease `owner` holds, so another process takes those runs without waiting. */
    release: (owner: string) =>
      dead(
        db
          .update(table)
          .set({ owner: null, leaseUntil: null })
          .where(and(eq(table.owner, owner), eq(table.status, "running"))),
      ),
    /** End a run: its final value, its status and when it ended, and nobody holds it. */
    finish: (key: string, value: string, status: RunStatus, at: number) =>
      dead(
        db
          .update(table)
          .set({
            value,
            status,
            finishedAt: at,
            owner: null,
            leaseUntil: null,
          })
          .where(eq(table.key, key)),
      ),
    /** Unfinished runs nobody holds. */
    unheld: (now: number) =>
      dead<{ key: string; value: string }[]>(
        db
          .select({ key: table.key, value: table.value })
          .from(table)
          .where(and(eq(table.status, "running"), free(now))),
      ),
    /**
     * The ids of up to `limit` runs that ended with `status` before `before`,
     * and whose parent run, if any, is not running: the parent's replay reads
     * what its children ended with.
     */
    endedBefore: (status: RunStatus, before: number, limit: number) =>
      dead<{ runId: string }[]>(
        db
          .select({ runId: table.runId })
          .from(table)
          .where(
            and(
              eq(table.status, status),
              lt(table.finishedAt, before),
              sql`not exists (select 1 from ${sql.raw(WORKFLOW_TABLE)} parent where parent.run_id = ${table.parentId} and parent.status = 'running')`,
            ),
          )
          .limit(limit),
      ).pipe(Effect.map((rows) => rows.map((row) => row.runId))),
    /** Delete every row of these runs. */
    remove: (runIds: readonly string[]) =>
      dead(db.delete(table).where(inArray(table.runId, [...runIds]))),
    /** The keys of the durable deferreds saved for these runs. */
    deferreds: (runIds: readonly string[]) =>
      dead<{ key: string }[]>(
        db
          .select({ key: table.key })
          .from(table)
          .where(
            and(
              inArray(table.runId, [...runIds]),
              like(table.key, "deferred/%"),
            ),
          ),
      ).pipe(Effect.map((rows) => rows.map((row) => row.key))),
  };
}
