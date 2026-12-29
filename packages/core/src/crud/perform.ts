import { reporterMarks } from "../validation-issues";
import { asRun } from "../told";
import { Cause, Effect, Exit, Option, Result } from "effect";
import {
  type Column,
  type SQL,
  and,
  or,
  eq,
  gt,
  gte,
  lt,
  lte,
  asc,
  desc,
  sql,
} from "drizzle-orm";
import { handler } from "../handler";
import { runGuard } from "../guard";
import { isInlineAudit, recordInline } from "../audit";
import { crudEventName, crudEventSource } from "../events/catalog";
import type { EventChecker } from "../events/catalog";
import { Events, type EventRecorder } from "../events/hub";
import { runInTransaction } from "../events/transaction";
import type { CrudEventPayload } from "../events/types";
import {
  BrickError,
  Conflict,
  Forbidden,
  NotFound,
  codeOf,
  failureOfCause,
  untold,
  isDeclaredOrStandard,
  prefixedFailure,
  statusOf,
  type Failure,
} from "../errors";
import { HOOK_NAMES, type HostHooks } from "../plugin-hooks";
import type { AnyResource } from "../resource";
import {
  columnValue,
  databaseValue,
  decodeCursor,
  encodeCursor,
  isMicrosecondTime,
  invalid,
  jsonValue,
} from "./codec";
import type {
  BulkOperation,
  CrudAccess,
  CrudHooks,
  CrudResource,
  Fields,
  Operation,
} from "./types";
import { statements } from "./statement";
import { condition } from "./where";
import { interruptAsFailure, tell } from "../failures";

/** Each bulk operation runs its single-row operation once per item. */
export const bulkOperations: Record<
  BulkOperation,
  "create" | "update" | "delete"
> = {
  bulkCreate: "create",
  bulkUpdate: "update",
  bulkDelete: "delete",
};

/** The hooks that make a write open its own transaction. */
const writeHooks = {
  create: ["beforeCreate", "afterCreate"],
  update: ["beforeUpdate", "afterUpdate"],
  delete: ["beforeDelete", "afterDelete"],
} as const satisfies Record<string, readonly (keyof CrudHooks)[]>;

/** Whether an error, or what it wraps, is a unique or primary key violation. */
function uniqueViolation(error: unknown, depth = 0): boolean {
  if (depth > 6 || !error || typeof error !== "object") return false;
  if (Cause.isCause(error)) {
    const found = Cause.findError(error);
    return Result.isSuccess(found) && uniqueViolation(found.success, depth + 1);
  }
  const { _tag, code, cause, reason } = error as Record<string, unknown>;
  return (
    _tag === "UniqueViolation" ||
    [
      "23505",
      "SQLITE_CONSTRAINT_UNIQUE",
      "SQLITE_CONSTRAINT_PRIMARYKEY",
    ].includes(String(code)) ||
    uniqueViolation(reason, depth + 1) ||
    uniqueViolation(cause, depth + 1)
  );
}

export interface CrudModel {
  /** The service, whose event catalog checks the events a write records. */
  service: EventChecker;
  /** Whether writes record `<resource>.create|update|delete` events (default true). */
  events: boolean;
  access: "public" | CrudAccess<any, any>;
  hooks: CrudHooks<any>;
  resource: CrudResource;
  fields: Fields;
  columns: Record<string, Column>;
  readable: string[];
  defaultLimit: number;
  /** The hooks plugins installed on the resource and the service, read at each call: a plugin may be installed after `crud`. */
  hostHooks: () => readonly { hooks: HostHooks; resource: AnyResource }[];
  /** The engine of the service's database: only SQLite's reads are prepared and kept. */
  engine?: "sqlite" | "postgres" | undefined;
}

/** What a bulk call shares with each of its items: its transaction, and the recorder of its events. */
interface Outer {
  tx: any;
  record?: EventRecorder | undefined;
}

/** `copy` with what Effect's reporters read of `failure`. Defined and not assigned: its class may have them as getters. */
const withMarks = <E extends object>(copy: E, failure: object): E => {
  for (const [key, value] of Object.entries(reporterMarks(failure)))
    Object.defineProperty(copy, key, { value, enumerable: true });
  return copy;
};

/** `failure` for item `index` of a batch: the same status and code, a longer message, and the item in `details`. */
function prefixItem(
  failure: Failure,
  index: number,
  wasTold: boolean,
): Failure {
  const message = `Item ${index}: ${failure.message}`;
  const details = {
    index,
    code: codeOf(failure),
    message: failure.message,
  };
  // The prefixed error keeps the original as its cause, so the log keeps the trail.
  const cause = failure.cause ?? failure;
  if (failure instanceof BrickError)
    return prefixedFailure(
      failure,
      withMarks(
        new BrickError({
          code: failure.code,
          message,
          status: statusOf(failure),
          details,
          cause,
        }),
        failure,
      ),
      wasTold,
    );
  const copy = new (failure.constructor as new (fields: object) => Failure)({
    message,
    details,
  });
  Object.defineProperty(copy, "cause", { value: cause, configurable: true });
  withMarks(copy, failure);
  return prefixedFailure(failure, copy, wasTold);
}

const holdsError = (reason: Cause.Reason<unknown>, error: unknown) =>
  (Cause.isFailReason(reason) && reason.error === error) ||
  (Cause.isDieReason(reason) && reason.defect === error);

const attempt = <A>(build: () => A) =>
  Effect.try({ try: build, catch: (error) => error });

export function operations(model: CrudModel) {
  const { resource, columns, readable } = model;
  // A generator callback runs as `Effect.fn("<service>.<resource>.<callback>")`.
  const span = (callback: string) =>
    `${model.service.name}.${resource.name}.${callback}`;
  const access: "public" | CrudAccess<any, any> =
    model.access === "public"
      ? "public"
      : {
          ...model.access,
          guard:
            model.access.guard && handler(span("guard"), model.access.guard),
          scope:
            model.access.scope && handler(span("scope"), model.access.scope),
        };
  const fields = Object.fromEntries(
    Object.entries(model.fields).map(([key, policy]) => [
      key,
      {
        ...policy,
        scrub: policy.scrub && handler(span(`${key}.scrub`), policy.scrub),
        ...(policy.resolve && {
          resolve: handler(span(`${key}.resolve`), policy.resolve),
        }),
      },
    ]),
  );
  const ownHooks = Object.fromEntries(
    Object.entries(model.hooks).map(([name, hook]) => [
      name,
      hook && handler(span(name), hook as (args: never) => unknown),
    ]),
  ) as CrudHooks<any>;
  /** The `crud` hooks, then those of plugins on the resource, then on the service. */
  const hooksOf = (): CrudHooks<any> => {
    const hosted = model.hostHooks();
    if (!hosted.length) return ownHooks;
    const merged: Record<string, (args: unknown) => Effect.Effect<unknown>> =
      {};
    for (const name of HOOK_NAMES) {
      const chain = [
        ownHooks[name as keyof CrudHooks],
        ...hosted.flatMap(({ hooks, resource: host }) =>
          (hooks[name] ?? []).map(
            (hook) => (args: any) => hook({ ...args, resource: host }),
          ),
        ),
      ].filter((hook) => hook !== undefined) as ((
        args: unknown,
      ) => Effect.Effect<unknown>)[];
      if (!chain.length) continue;
      merged[name] =
        name === "afterCommit"
          ? // The write is committed: every hook runs, and each failure is reported.
            (args) =>
              Effect.forEach(chain, (hook) =>
                Effect.exit(Effect.suspend(() => hook(args))),
              ).pipe(
                Effect.flatMap((exits) => {
                  const reasons = exits
                    .filter(Exit.isFailure)
                    .flatMap(
                      ({ cause }) =>
                        interruptAsFailure(cause)
                          .reasons as Cause.Cause<never>["reasons"],
                    );
                  return reasons.length
                    ? Effect.failCause(Cause.fromReasons(reasons))
                    : Effect.void;
                }),
              )
          : (args) =>
              Effect.forEach(chain, (hook) => hook(args), { discard: true });
    }
    return merged;
  };
  const idColumn = resource.id;
  const eventRow = (row: Record<string, unknown>) =>
    Object.fromEntries(readable.map((field) => [field, jsonValue(row[field])]));
  const eventId = (row: Record<string, unknown>) =>
    jsonValue(row[resource.idField]);
  /** The events hub when this write is to record an event: events on, an outbox on the database, and a listener that wants it. */
  const recorderFor = (
    db: unknown,
    operation: "create" | "update" | "delete",
  ) =>
    Effect.map(Effect.serviceOption(Events), (hub) =>
      model.events &&
      Option.isSome(hub) &&
      hub.value.records(db) &&
      hub.value.wants(crudEventName(resource.name, operation))
        ? hub.value
        : undefined,
    );
  const eventContext = (ctx: any) => ({
    traceId: ctx.traceId as string | undefined,
    source: crudEventSource(model.service.name, resource.name),
    service: model.service,
  });
  const cursorColumns = new Set(
    readable.filter((key) => !fields[key]!.scrub).map((key) => columns[key]),
  );

  const statement = statements();
  /**
   * Whether a call's statement is prepared and kept per database:
   * SQLite, a read, over the app's own database handle, and no scope (its SQL
   * changes per call). A write builds its statement each time: it runs in a
   * transaction, whose handle is new for every call.
   */
  const cacheable = (operation: Operation, scope: unknown, outer?: Outer) =>
    ["list", "findOne", "get", "count", "exists"].includes(operation) &&
    !scope &&
    !outer &&
    model.engine === "sqlite";

  /** A call's statement parts: the scope, the filters and, for one row, its id. */
  const begin = (
    operation: Operation,
    input: any,
    scope: SQL | undefined,
    outer?: Outer,
  ) => {
    // A create's input is the row, whose columns may be called `where` or `select`.
    const asked = operation === "create" ? {} : input;
    const derived: string[] = asked.include ?? [];
    const selected: string[] = [...(asked.select ?? readable), ...derived];
    const query = statement(cacheable(operation, scope, outer), [
      operation,
      selected,
      asked.orderBy,
    ]);
    const where = and(
      scope,
      asked.where ? condition(asked.where, columns, query) : undefined,
      ["get", "update", "delete"].includes(operation)
        ? eq(
            idColumn,
            query.bind(
              // An id its column can't hold names no row.
              columnValue(idColumn, input.id) ??
                (() => {
                  throw new NotFound({ message: "Resource not found" });
                })(),
              idColumn,
            ),
          )
        : undefined,
    );
    return { operation, input, scope, derived, selected, query, where };
  };
  type Call = ReturnType<typeof begin> & {
    db: any;
    ctx: any;
    outer?: Outer;
  };

  /** The select behind list, findOne and get, with its cursor and limits. */
  const rowsQuery = ({
    operation,
    input,
    where,
    selected,
    derived,
    query,
  }: Call) => {
    // Keyset pagination: order by the sort fields plus the id, and start
    // after the row the cursor names.
    const paging = operation === "list" && input.cursor !== undefined;
    // A paging read selects the sort values too, so it is another statement.
    if (paging) query.shape.push("paging");
    const sorts: { field: string; direction: string }[] = input.orderBy ?? [];
    // The sort is on the column itself where it can be: an index does not serve an
    // expression on it. A `real` pages as the double it reads as.
    const sortKey = (column: Column): SQL =>
      paging && column.columnType === "PgReal"
        ? sql`${column}::float8`
        : sql`${column}`.mapWith(column);
    const keyset = sorts.map((sort) => ({
      column: columns[sort.field] as Column,
      key: sortKey(columns[sort.field] as Column),
      desc: sort.direction === "desc",
    }));
    if (paging) {
      if (input.offset) invalid("Use cursor or offset, not both");
      if (!keyset.some((key) => key.column === idColumn))
        keyset.push({ column: idColumn, key: sortKey(idColumn), desc: false });
      if (keyset.some((key) => !key.column.notNull))
        invalid("Cursor pagination needs sort fields that are not null");
      // A cursor carries its sort values to the client and back, so it may
      // hold only what the caller already reads: no value leaks, and a
      // forged cursor filters on nothing the caller cannot see.
      if (keyset.some((key) => !cursorColumns.has(key.column)))
        invalid(
          "Cursor pagination needs sort fields and an ID that are readable and not scrubbed",
        );
    }
    const cursorSpec = sorts
      .map((sort) => `${sort.field}:${sort.direction}`)
      .join(",");
    let after: SQL | undefined;
    if (paging && input.cursor !== null) {
      const values = decodeCursor(input.cursor, cursorSpec, keyset);
      query.shape.push("after");
      const bound = (index: number) => {
        const { column } = keyset[index]!;
        return isMicrosecondTime(column)
          ? sql`${values[index]}::${sql.raw(column.getSQLType())}`
          : // Encoded by the column, also when the key is a SQL expression on it.
            query.bind(databaseValue(column, values[index]), column);
      };
      // (a, b) after (x, y): a > x OR (a = x AND b > y), per direction.
      for (let index = keyset.length - 1; index >= 0; index--) {
        const { key, desc: down } = keyset[index]!;
        const past = down ? lt(key, bound(index)) : gt(key, bound(index));
        after = after ? or(past, and(eq(key, bound(index)), after)) : past;
      }
      // It follows from the rest that a >= x. Said on its own, it lets an index
      // start at the cursor; from the `or` alone, it reads every row before it.
      if (keyset.length > 1) {
        const { key, desc: down } = keyset[0]!;
        after = and(down ? lte(key, bound(0)) : gte(key, bound(0)), after);
      }
    }
    const selectedProjection = Object.fromEntries(
      selected
        .filter((key) => !fields[key]!.resolve)
        .map((key) => [key, columns[key]]),
    );
    // A sentinel permits resources with no readable fields without exposing the id.
    const projection = {
      ...(derived.length
        ? columns
        : Object.keys(selectedProjection).length
          ? selectedProjection
          : { __brickSentinel: idColumn }),
      // The next cursor needs the sort values, even when not selected.
      ...(paging
        ? Object.fromEntries(
            keyset.map(({ column, key }, index) => [
              `__brickKey${index}`,
              // As JSON, Postgres writes a time in full, whatever the session's DateStyle.
              isMicrosecondTime(column)
                ? sql`to_json(${column}) #>> '{}'`
                : key,
            ]),
          )
        : {}),
    };
    const limit =
      operation === "list" ? (input.limit ?? model.defaultLimit) : 1;
    const ordering = keyset.map((key) =>
      key.desc ? desc(key.key) : asc(key.key),
    );
    const offset = input.offset ?? 0;
    // One extra row tells whether there is a next page.
    const boundLimit = query.bind(paging ? limit + 1 : limit);
    const boundOffset = query.bind(offset);
    return {
      paging,
      limit,
      offset,
      next: (last: Record<string, unknown>) =>
        encodeCursor(
          cursorSpec,
          keyset.map((_, index) => last[`__brickKey${index}`]),
        ),
      build: (db: any) =>
        db
          .select(projection)
          .from(resource.table)
          .where(after ? and(where, after) : where)
          .orderBy(...ordering)
          .limit(boundLimit)
          .offset(boundOffset),
    };
  };

  const resolveRows = (call: Call, rows: Record<string, unknown>[]) =>
    Effect.gen(function* () {
      if (!rows.length) return rows;
      const resolved = rows.map((row) => ({ ...row }));
      for (const key of call.derived) {
        const values = yield* fields[key]!.resolve!({ rows, ctx: call.ctx });
        if (values.length !== rows.length)
          return yield* Effect.die(
            new Error(
              `Derived CRUD field '${key}' returned an incorrect number of values`,
            ),
          );
        for (let index = 0; index < rows.length; index++)
          resolved[index]![key] = values[index];
      }
      return resolved;
    });
  const scrub = (call: Call, row: Record<string, unknown>) =>
    Effect.gen(function* () {
      const result: Record<string, unknown> = {};
      for (const key of call.selected) {
        const value = jsonValue(row[key]);
        const scrubbed = fields[key]!.scrub;
        result[key] = scrubbed
          ? yield* scrubbed({ value, ctx: call.ctx })
          : value;
      }
      return result;
    });
  const count = (
    call: Call,
    part: string,
  ): Effect.Effect<number, unknown, any> =>
    Effect.map(
      call.query.run(call.db, part, () =>
        call.db
          .select({ count: sql<number>`count(*)`.mapWith(Number) })
          .from(resource.table)
          .where(call.where),
      ) as Effect.Effect<{ count: number }[], unknown, any>,
      (rows) => rows[0]!.count,
    );

  const read = (call: Call) =>
    Effect.gen(function* () {
      const { operation, input, db } = call;
      const rowsOf = yield* attempt(() => rowsQuery(call));
      const fetched: Record<string, unknown>[] = yield* call.query.run(
        db,
        "rows",
        () => rowsOf.build(db),
      );
      const more = rowsOf.paging && fetched.length > rowsOf.limit;
      const rows = yield* resolveRows(
        call,
        more ? fetched.slice(0, rowsOf.limit) : fetched,
      );
      if (operation === "get") {
        if (!rows[0])
          return yield* new NotFound({ message: "Resource not found" });
        return yield* scrub(call, rows[0]);
      }
      if (operation === "findOne")
        return rows[0] ? yield* scrub(call, rows[0]) : null;
      const result: any = {
        items: yield* Effect.forEach(rows, (row) => scrub(call, row)),
        limit: rowsOf.limit,
        offset: rowsOf.offset,
      };
      if (rowsOf.paging) {
        const last = rows.at(-1);
        result.nextCursor = more && last ? rowsOf.next(last) : null;
      }
      if (input.includeTotal) result.total = yield* count(call, "total");
      return result;
    });

  const run = <K extends keyof CrudHooks>(
    name: K,
    args: Parameters<NonNullable<CrudHooks[K]>>[0],
  ): Effect.Effect<void, unknown, any> =>
    ((
      hooksOf()[name] as ((args: unknown) => Effect.Effect<void>) | undefined
    )?.(args) ?? Effect.void) as Effect.Effect<void, unknown, any>;

  /**
   * Runs a write in the bulk call's transaction, in the event recorder's, or
   * in one opened for its hooks or its audit row.
   */
  const transaction = <A>(
    call: Call,
    fn: (tx: any, record?: EventRecorder) => Effect.Effect<A, unknown, any>,
  ): Effect.Effect<A, unknown, any> =>
    Effect.gen(function* () {
      if (call.outer) return yield* fn(call.outer.tx, call.outer.record);
      const operation = call.operation as keyof typeof writeHooks;
      const hub = yield* recorderFor(call.db, operation);
      if (hub)
        return yield* hub.transaction(call.db, eventContext(call.ctx), fn);
      const current = hooksOf();
      const hooked =
        writeHooks[operation].some((name) => current[name]) ||
        isInlineAudit(call.ctx);
      return yield* hooked
        ? runInTransaction(call.db, (tx) => fn(tx))
        : fn(call.db);
    });
  /** The audit row of a write, in the write's transaction, when the running action records itself inline. */
  const recordAudit = (
    call: Call,
    tx: any,
    operation: "create" | "update" | "delete",
    id: unknown,
  ): Effect.Effect<void, unknown> =>
    isInlineAudit(call.ctx)
      ? recordInline(call.ctx, tx, {
          action: `${resource.name}.${operation}`,
          resource: resource.name,
          recordId: id,
        })
      : Effect.void;

  /** Runs `afterCommit` once the write is committed: after the outermost transaction's commit, if one is open. */
  const committed = (
    call: Call,
    args:
      | { operation: "create" | "update"; row: Record<string, unknown> }
      | { operation: "delete" },
  ): Effect.Effect<void, never, any> => {
    const { afterCommit } = hooksOf();
    if (!afterCommit) return Effect.void;
    // `hooksOf` has run a generator hook as an Effect.
    const hook = (
      afterCommit({
        ...args,
        id: "row" in args ? args.row[resource.idField] : call.input.id,
        ctx: call.ctx,
      } as Parameters<typeof afterCommit>[0]) as Effect.Effect<
        unknown,
        unknown,
        any
      >
    ).pipe(
      asRun,
      Effect.catchCause((cause) =>
        // The write is committed: report the failure, keep the result.
        tell(
          `${resource.name} afterCommit hook failed`,
          interruptAsFailure(cause),
          {
            place: "hook",
            name: `${resource.name}.afterCommit`,
            requestId: call.ctx.requestId,
            traceId: call.ctx.traceId,
          },
        ),
      ),
    ) as Effect.Effect<void, never, any>;
    const client = call.ctx.db?.$client;
    return client?.afterCommit ? client.afterCommit(hook) : hook;
  };

  const remove = (call: Call) =>
    Effect.gen(function* () {
      const { input, ctx, where } = call;
      yield* transaction(call, (tx, record) =>
        Effect.gen(function* () {
          const args = { id: input.id, ctx, tx, resource };
          yield* run("beforeDelete", args);
          const rows: Record<string, unknown>[] = yield* tx
            .delete(resource.table)
            .where(where)
            .returning(record ? columns : { id: idColumn });
          if (!rows.length)
            return yield* new NotFound({ message: "Resource not found" });
          if (record)
            yield* record(crudEventName(resource.name, "delete"), {
              id: eventId(rows[0]!),
              row: eventRow(rows[0]!),
            } satisfies CrudEventPayload);
          yield* run("afterDelete", args);
          yield* recordAudit(call, tx, "delete", input.id);
        }),
      );
      yield* committed(call, { operation: "delete" });
      return { success: true };
    });

  /** The row an update is about to change, locked where the database can, from inside the call's scope. */
  const lockedRow = (tx: any, where: SQL | undefined) => {
    const select = tx
      .select(columns)
      .from(resource.table)
      .where(where)
      .limit(1);
    return (
      typeof select.for === "function" ? select.for("update") : select
    ) as Effect.Effect<Record<string, unknown>[], unknown, any>;
  };

  const write = (call: Call) =>
    Effect.gen(function* () {
      const { input, ctx, where } = call;
      const operation = call.operation as "create" | "update";
      // Create scope cannot be enforced with INSERT WHERE: require explicit authorization.
      if (operation === "create" && call.scope)
        return yield* new Forbidden({
          message: "Row-scoped creation requires an explicit create policy",
        });
      const rows: Record<string, unknown>[] = yield* transaction(
        call,
        (tx, record) =>
          Effect.gen(function* () {
            const data = { ...(operation === "create" ? input : input.data) };
            const args = { ctx, tx, resource };
            if (operation === "create")
              yield* run("beforeCreate", { ...args, data });
            else yield* run("beforeUpdate", { ...args, id: input.id, data });
            // Hooks are trusted and may set internal columns, but must use real table keys.
            for (const field of Object.keys(data))
              if (!Object.hasOwn(columns, field))
                return yield* Effect.die(
                  new Error(`Write hook supplied unknown field '${field}'`),
                );
            if (operation === "update" && !Object.keys(data).length)
              return yield* attempt(() =>
                invalid("Update requires at least one field"),
              );
            const stored = yield* attempt(() =>
              Object.fromEntries(
                Object.keys(data)
                  .sort((a, b) => (a < b ? -1 : 1))
                  .map((field) => [
                    field,
                    databaseValue(columns[field]!, data[field]),
                  ]),
              ),
            );
            const before: Record<string, unknown> | undefined =
              record && operation === "update"
                ? (yield* lockedRow(tx, where))[0]
                : undefined;
            const written: Record<string, unknown>[] = yield* (
              operation === "create"
                ? tx.insert(resource.table).values(stored).returning(columns)
                : tx
                    .update(resource.table)
                    .set(stored)
                    .where(where)
                    .returning(columns)
            ).pipe(
              Effect.catch((cause: unknown) =>
                uniqueViolation(cause)
                  ? new Conflict({ message: "Resource already exists" })
                  : Effect.fail(cause),
              ),
            );
            if (!written[0])
              return yield* new NotFound({ message: "Resource not found" });
            if (record)
              yield* record(
                crudEventName(resource.name, operation),
                (operation === "create"
                  ? { id: eventId(written[0]), row: eventRow(written[0]) }
                  : {
                      id: eventId(written[0]),
                      before: eventRow(before ?? {}),
                      after: eventRow(written[0]),
                    }) satisfies CrudEventPayload,
              );
            if (operation === "create")
              yield* run("afterCreate", { ...args, row: written[0] });
            else
              yield* run("afterUpdate", {
                ...args,
                id: input.id,
                row: written[0],
              });
            yield* recordAudit(
              call,
              tx,
              operation,
              written[0][resource.idField],
            );
            return written;
          }),
      );
      yield* committed(call, { operation, row: rows[0]! });
      return yield* scrub(call, (yield* resolveRows(call, rows))[0]!);
    });

  /** Whether a call may go ahead: `access`' `guard`, which is absent when nothing allows it. */
  const guard = (operation: Operation, input: any, ctx: any) =>
    access === "public"
      ? Effect.void
      : runGuard(
          `Resource '${resource.name}' guard`,
          // `handler` ran a generator guard as an Effect when the access was built.
          (access.guard?.({ operation, input, ctx }) as
            | Effect.Effect<unknown, unknown, any>
            | undefined) ??
            Effect.fail(
              new Forbidden({
                message: `Access denied for action '${resource.name}.${operation}'`,
              }),
            ),
        );

  const perform = (
    operation: Operation,
    input: any,
    ctx: any,
    outer?: Outer,
  ): Effect.Effect<any, unknown, any> =>
    Effect.gen(function* () {
      if (outer) yield* guard(operation, input, ctx);
      const db = outer?.tx ?? ctx.db;
      if (!db)
        return yield* Effect.die(
          new Error("CRUD requires a configured database"),
        );
      const scope =
        access !== "public" && access.scope
          ? yield* access.scope({ operation, ctx })
          : undefined;
      const call: Call = {
        ...(yield* attempt(() => begin(operation, input, scope, outer))),
        db,
        ctx,
        outer,
      };
      switch (operation) {
        case "list":
        case "findOne":
        case "get":
          return yield* read(call);
        case "count":
          return { count: yield* count(call, "count") };
        case "exists": {
          const rows: unknown[] = yield* call.query.run(db, "exists", () =>
            db
              .select({ id: idColumn })
              .from(resource.table)
              .where(call.where)
              .limit(1),
          );
          return { exists: rows.length > 0 };
        }
        case "delete":
          return yield* remove(call);
        default:
          return yield* write(call);
      }
    });

  /** One transaction for the whole batch: every item goes through the single-row path (guard, scope, hooks) or nothing is kept. */
  const performBulk = (
    operation: BulkOperation,
    input: any,
    ctx: any,
  ): Effect.Effect<any, unknown, any> =>
    Effect.gen(function* () {
      const single = bulkOperations[operation];
      const items: any[] =
        single === "delete"
          ? input.ids.map((id: unknown) => ({ id }))
          : input.items;
      if (!ctx.db)
        return yield* Effect.die(
          new Error("CRUD requires a configured database"),
        );
      const body = (tx: any, record?: EventRecorder) =>
        Effect.forEach(items, (item, index) =>
          perform(single, item, ctx, { tx, record }).pipe(
            // A declared error thrown by a hook arrives as a defect; it is prefixed like a failed one.
            Effect.catchCause((cause) => {
              const failure = failureOfCause(cause);
              return failure !== undefined &&
                (failure instanceof BrickError || isDeclaredOrStandard(failure))
                ? Effect.failCause(
                    Cause.fromReasons([
                      Cause.makeFailReason(
                        prefixItem(
                          failure,
                          index,
                          !untold(cause, ctx).some((reason) =>
                            holdsError(reason, failure),
                          ),
                        ),
                      ),
                      // What crashed beside it, such as a cleanup.
                      ...cause.reasons.filter(
                        (reason) => !holdsError(reason, failure),
                      ),
                    ]),
                  )
                : Effect.failCause(cause);
            }),
          ),
        );
      const hub = yield* recorderFor(ctx.db, single);
      const results: unknown[] = yield* hub
        ? hub.transaction(ctx.db, eventContext(ctx), body)
        : runInTransaction(ctx.db, (tx) => body(tx));
      return single === "delete"
        ? { count: results.length }
        : { items: results };
    });

  return { perform, performBulk, guard };
}
