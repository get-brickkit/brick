import { inArray } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  bigserial,
  jsonb,
  pgTable,
  text as pgText,
  timestamp,
} from "drizzle-orm/pg-core";
import {
  integer as sqliteInteger,
  sqliteTable,
  text as sqliteText,
} from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import type { Stage } from "./action";
import { CurrentIdentity, type Identity } from "./actor";
import { DashboardIdentity } from "./dashboard-identity";
import type { AnyDatabaseHandle } from "./db";

const AUDIT = Symbol.for("brickkit.core.audit");

function sqliteAudit(name: string) {
  return sqliteTable(name, {
    seq: sqliteInteger("seq").primaryKey({ autoIncrement: true }),
    id: sqliteText("id").notNull().unique(),
    at: sqliteInteger("at", { mode: "timestamp_ms" }).notNull(),
    service: sqliteText("service").notNull(),
    action: sqliteText("action").notNull(),
    resource: sqliteText("resource"),
    recordId: sqliteText("record_id"),
    actorId: sqliteText("actor_id"),
    actorLabel: sqliteText("actor_label"),
    tenant: sqliteText("tenant"),
    traceId: sqliteText("trace_id"),
    requestId: sqliteText("request_id"),
    meta: sqliteText("meta", { mode: "json" }),
  });
}

function postgresAudit(name: string) {
  return pgTable(name, {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    id: pgText("id").notNull().unique(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    service: pgText("service").notNull(),
    action: pgText("action").notNull(),
    resource: pgText("resource"),
    recordId: pgText("record_id"),
    actorId: pgText("actor_id"),
    actorLabel: pgText("actor_label"),
    tenant: pgText("tenant"),
    traceId: pgText("trace_id"),
    requestId: pgText("request_id"),
    meta: jsonb("meta"),
  });
}

/** The audit table of a SQLite database. */
export type SQLiteAuditTable = ReturnType<typeof sqliteAudit>;
/** The audit table of a Postgres database. */
export type PostgresAuditTable = ReturnType<typeof postgresAudit>;
/** An audit table, made by `auditTable`. */
export type AuditTable = SQLiteAuditTable | PostgresAuditTable;

/**
 * The audit table: one row per change, saying who made it, what ran and on
 * which record. A service whose database holds it records every action that is
 * not a `GET`. Brick only ever inserts into it. It has the columns of
 * the 0.16 table, so an app keeps its log across the upgrade.
 *
 * Brick does not create tables for you: put this in the database's tables and
 * your migration tool (such as drizzle-kit) creates it. A middleware of
 * the service must declare an `identity`: that is where the actor comes from,
 * its `id`, and optional `label` and `tenant`.
 *
 * @param engine - The database engine, `"sqlite"` or `"postgres"`.
 * @param options - `name` to call the table something other than `brick_audit`.
 * @example
 * export const auditLog = Brick.auditTable("postgres");
 * export const database = Brick.Database("shop", { tables: { orders, auditLog }, postgres: url });
 */
export function auditTable(
  engine: "sqlite",
  options?: { name?: string },
): SQLiteAuditTable;
export function auditTable(
  engine: "postgres",
  options?: { name?: string },
): PostgresAuditTable;
export function auditTable(
  engine: "sqlite" | "postgres",
  options: { name?: string } = {},
): AuditTable {
  const name = options.name ?? "brick_audit";
  const table = engine === "sqlite" ? sqliteAudit(name) : postgresAudit(name);
  Object.defineProperty(table, AUDIT, { value: { engine } });
  return table;
}

/** Whether a value is an audit table made by `auditTable`. */
export function isAuditTable(value: unknown): value is AuditTable {
  return typeof value === "object" && value !== null && AUDIT in value;
}

/** The audit table among the tables of a database. */
export const auditTableOf = (
  database: AnyDatabaseHandle | undefined,
): AuditTable | undefined =>
  database && Object.values(database.tables).find(isAuditTable);

/** What an action says of its audit row. `false` leaves the action out. */
export interface AuditOptions<TInput = any, TOutput = any> {
  /** Which kind of record the action changes. */
  readonly resource?: string;
  /** Which record: its id, as a string or number; anything else is stored as JSON. */
  readonly record?: (args: { input: TInput; result: TOutput }) => unknown;
}

/**
 * Marks the `audit` option of an action that writes its own row, in its own
 * transaction, through `recordInline`: what CRUD and commands do. The stage
 * then adds no row of its own.
 */
const INLINE = Symbol.for("brickkit.core.audit.inline");

/** The `audit` option of an action that records itself inline, for `resource`. */
export const inlineAuditOptions = (options: AuditOptions): AuditOptions =>
  Object.assign({ ...options }, { [INLINE]: true });

interface Call {
  /** The running recorded action; `undefined` where the action is not recorded. */
  readonly action: string | undefined;
  /** The action records itself in its own transaction, so the stage writes no row. */
  readonly inline: boolean;
  /** Where the row goes: the service and its audit table. */
  readonly target: { service: string; table: AuditTable };
  /** The ids of rows `recordAudit` wrote with a transaction of the caller's. */
  readonly inTransaction: string[];
}
const calls = new WeakMap<object, Call>();
const targets = new WeakMap<object, { service: string; table: AuditTable }>();

/** Lets `recordAudit` find the service and the table of an action's `ctx`. */
export function bindAuditTarget(
  ctx: object,
  service: string,
  table: AuditTable,
): void {
  targets.set(ctx, { service, table });
}

const recordIdText = (id: unknown): string | null =>
  id === undefined || id === null
    ? null
    : typeof id === "string"
      ? id
      : typeof id === "number" || typeof id === "bigint"
        ? String(id)
        : (JSON.stringify(id) ?? null);

/**
 * Who the audit log names: the call's identity, else the dashboard user who made
 * the call through the dashboard (a public write tool has no middleware, so no
 * identity), else nobody.
 */
const auditActor = Effect.gen(function* () {
  const identity = yield* CurrentIdentity;
  if (identity) return identity;
  const user = (yield* DashboardIdentity)?.user;
  return user
    ? ({
        id: user.id,
        ...(user.name !== undefined && { label: user.name }),
      } satisfies Identity)
    : null;
});

function auditRow(
  ctx: { traceId?: string; requestId?: string },
  service: string,
  actor: Identity | null,
  entry: {
    action: string;
    resource?: string | undefined;
    recordId?: unknown;
    meta?: unknown;
  },
) {
  return {
    id: crypto.randomUUID(),
    at: new Date(),
    service,
    action: entry.action,
    resource: entry.resource ?? null,
    recordId: recordIdText(entry.recordId),
    actorId: actor?.id ?? null,
    actorLabel: actor?.label ?? null,
    tenant: actor?.tenant ?? null,
    traceId: ctx.traceId ?? null,
    requestId: ctx.requestId ?? null,
    meta: entry.meta ?? null,
  };
}

/**
 * The stage of an action in a service whose database holds an audit table: it
 * inserts the call's row after the call succeeded, and its output checked
 * (it sits between `guard` and the output check). A call that fails,
 * is refused or is invalid leaves no row, and a row that cannot be written is
 * logged without failing the call. A `GET` and `audit: false` are not recorded.
 */
export function auditStage(
  config: {
    name: string;
    method?: string | undefined;
    audit?: false | AuditOptions | undefined;
  },
  service: { name: string; database: AnyDatabaseHandle | undefined },
  /** What `setActionAudit` said of the action, read per call since a plugin says it after the action is made. */
  modeOf?: () => "inline" | "none" | undefined,
): Stage | undefined {
  const table = auditTableOf(service.database);
  if (!table) return undefined;
  const options = config.audit || undefined;
  return {
    name: "audit",
    run: (call, next) =>
      Effect.gen(function* () {
        const { ctx } = call;
        const mode = modeOf?.();
        const recorded =
          config.audit !== false &&
          mode !== "none" &&
          (mode === "inline" || (config.method ?? "POST") !== "GET");
        const actor = yield* auditActor;
        const outer = calls.get(ctx);
        const inline =
          recorded &&
          (mode === "inline" || (options !== undefined && INLINE in options));
        const mine: Call = {
          action: recorded ? config.name : undefined,
          inline,
          target: { service: service.name, table },
          inTransaction: [],
        };
        calls.set(ctx, mine);
        const result = yield* next(call).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (outer) calls.set(ctx, outer);
              else calls.delete(ctx);
            }),
          ),
        );
        if (!recorded || inline) return result;
        if (mine.inTransaction.length) {
          const committed = yield* ctx.db
            .select({ id: table.id })
            .from(table)
            .where(inArray(table.id, mine.inTransaction))
            .pipe(
              Effect.catch((error) =>
                Effect.as(
                  Effect.logError(
                    `audit: could not tell whether the audit rows of '${config.name}' committed, so none is added`,
                    error,
                  ),
                  undefined,
                ),
              ),
            );
          // A read that failed says nothing: adding a row now could record the call twice.
          if (!committed || committed.length === mine.inTransaction.length)
            return result;
        }
        let row: ReturnType<typeof auditRow> | undefined;
        yield* Effect.gen(function* () {
          row = auditRow(ctx, service.name, actor, {
            action: config.name,
            resource: options?.resource,
          });
          row.recordId = recordIdText(
            options?.record?.({ input: call.input, result }),
          );
          yield* ctx.db.insert(table).values(row);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logError(
              `audit: '${config.name}' ran but its audit row was not written`,
              row,
              cause,
            ),
          ),
        );
        return result;
      }),
  };
}

/**
 * Record a change of your own from an action: for what Brick cannot see, or to
 * add `meta`. By default the row is inserted at once. Pass the `tx` of a
 * transaction you have open to commit it with your writes instead: once `tx`
 * commits it is the record of this call, and Brick does not add the automatic
 * row (when `tx` rolls back, it does).
 *
 * Brick copies no input or output into the log: `meta` holds what you pass.
 *
 * @param ctx - The action context: it names the service and the actor.
 * @param entry - `action` defaults to the running action's name, and is needed
 * in an action that is not itself recorded (a `GET`, `audit: false`).
 * `resource` and `recordId` say which record; `meta` is JSON of your choosing.
 * @param options - `tx`: an open transaction on the service's database.
 * @example
 * yield* recordAudit(ctx, { resource: "order", recordId: input.orderId, meta: { reason: input.reason } });
 */
export const recordAudit = (
  ctx: object,
  entry: {
    action?: string;
    resource?: string;
    recordId?: string | number;
    meta?: unknown;
  },
  options: { tx?: any } = {},
): Effect.Effect<void, EffectDrizzleQueryError> =>
  Effect.gen(function* () {
    const target = targets.get(ctx);
    if (!target)
      return yield* Effect.die(
        new Error(
          "recordAudit needs the ctx of an action of a service whose database holds an audit table",
        ),
      );
    const call = calls.get(ctx);
    const action = entry.action ?? call?.action;
    if (!action)
      return yield* Effect.die(
        new Error(
          "recordAudit needs an action: it defaults to the running action only when that action is recorded",
        ),
      );
    const row = auditRow(ctx, target.service, yield* auditActor, {
      ...entry,
      action,
    });
    const handle = options.tx ?? (ctx as { db: any }).db;
    yield* handle.insert(target.table).values(row) as Effect.Effect<
      unknown,
      EffectDrizzleQueryError
    >;
    if (options.tx !== undefined && call?.action)
      call.inTransaction.push(row.id);
  });

/**
 * Whether the action running with `ctx` records itself inline: its writes then
 * call `recordInline` in their transaction.
 */
export const isInlineAudit = (ctx: object): boolean =>
  calls.get(ctx)?.inline === true;

/**
 * Write the audit row of a write in the transaction `tx` of the write, so the
 * row commits or rolls back with it. The action is `entry.action`, as the
 * single operation's name (`person.create`, also inside a bulk call).
 */
export const recordInline = (
  ctx: object,
  tx: any,
  entry: { action: string; resource?: string; recordId?: unknown },
): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    const { target } = calls.get(ctx)!;
    const actor = yield* auditActor;
    yield* tx
      .insert(target.table)
      .values(auditRow(ctx, target.service, actor, entry)) as Effect.Effect<
      unknown,
      unknown
    >;
  });
