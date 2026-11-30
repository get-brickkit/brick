import { getTableColumns, getTableName, sql } from "drizzle-orm";
import { Cause, Effect } from "effect";

interface IndexOptions {
  /** The column that scopes rows to their owner, such as `userId`. */
  ownerField?: string;
  /** Columns that drive `ORDER BY`. Default `updated_at` and `created_at`. */
  sortFields?: string[];
  /** On PostgreSQL, columns that get a `pg_trgm` GIN index for substring search. */
  searchFields?: string[];
}

const nameOf = (table: unknown) => {
  const columns = getTableColumns(
    table as Parameters<typeof getTableColumns>[0],
  );
  return (field: string): string | undefined => {
    const own = (columns as Record<string, { name?: string }>)[field];
    if (own) return own.name ?? field;
    for (const column of Object.values(columns) as { name?: string }[])
      if (column.name === field) return column.name;
    return undefined;
  };
};

/** Idempotent B-tree index DDL for owner scoping, sort columns, and their composite. */
function indexDdl(table: unknown, options: IndexOptions): string[] {
  const tableName = getTableName(table as Parameters<typeof getTableName>[0]);
  const columnOf = nameOf(table);
  const statements: string[] = [];
  const seen = new Set<string>();
  const push = (name: string, columns: string[]) => {
    const clean = columns.filter(Boolean);
    if (!clean.length) return;
    const key = `${name}(${clean.join(",")})`;
    if (seen.has(key)) return;
    seen.add(key);
    const list = clean.map((column) => `"${column}"`).join(", ");
    statements.push(
      `CREATE INDEX IF NOT EXISTS "${name}" ON "${tableName}" (${list});`,
    );
  };
  const owner = options.ownerField && columnOf(options.ownerField);
  if (owner) push(`idx_${tableName}_${owner}`, [owner]);
  const sorts: string[] = [];
  for (const field of options.sortFields ?? ["updated_at", "created_at"]) {
    const column = columnOf(field);
    if (!column) continue;
    sorts.push(column);
    push(`idx_${tableName}_${column}`, [column]);
  }
  // The hot path for scoped, sorted lists.
  if (owner && sorts.length)
    push(`idx_${tableName}_${owner}_${sorts[0]}`, [owner, sorts[0]!]);
  return statements;
}

/**
 * Make sure the secondary indexes of a resource table exist: owner scope, sort
 * columns, and their composite. On PostgreSQL, `searchFields` also get
 * `pg_trgm` GIN indexes for fast substring matching, after the extension.
 * Statements run one after another. It is best effort: a statement that fails
 * (a read-only replica, no right to create `pg_trgm`) warns, and the rest
 * still run. Queries work without the indexes, only slower.
 *
 * @param db - The drizzle database, such as `ctx.db`.
 * @param table - The resource's table.
 * @example
 * yield* ensureResourceIndexes(ctx.db, pages, { ownerField: "userId", sortFields: ["createdAt"] });
 */
export const ensureResourceIndexes = (
  db: any,
  table: unknown,
  options: IndexOptions = {},
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (!db) return;
    const postgres =
      typeof db.execute === "function" && typeof db.run !== "function";
    const statements = indexDdl(table, options);
    if (postgres && options.searchFields?.length) {
      const tableName = getTableName(
        table as Parameters<typeof getTableName>[0],
      );
      const columnOf = nameOf(table);
      for (const field of options.searchFields) {
        const column = columnOf(field);
        if (column)
          statements.push(
            `CREATE INDEX IF NOT EXISTS "idx_${tableName}_${column}_trgm" ON "${tableName}" USING gin ("${column}" gin_trgm_ops);`,
          );
      }
    }
    if (!statements.length) return;
    if (postgres) statements.unshift("CREATE EXTENSION IF NOT EXISTS pg_trgm;");
    for (const statement of statements)
      yield* Effect.suspend(
        () =>
          (postgres
            ? db.execute(sql.raw(statement))
            : db.run(sql.raw(statement))) as Effect.Effect<unknown, unknown>,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() =>
            console.warn(
              `[Brick DB] Skipped an index: ${statement} (${Cause.pretty(cause).split("\n")[0]})`,
            ),
          ),
        ),
      );
  });
