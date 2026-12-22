import {
  integer as pgInteger,
  pgTable,
  text as pgText,
  timestamp,
} from "drizzle-orm/pg-core";
import {
  integer as sqliteInteger,
  sqliteTable,
  text as sqliteText,
} from "drizzle-orm/sqlite-core";

const PATCHES = Symbol.for("brickkit.core.patches");

function sqlitePatches(name: string) {
  return sqliteTable(name, {
    name: sqliteText("name").primaryKey(),
    appliedAt: sqliteInteger("applied_at", { mode: "timestamp_ms" }).notNull(),
    durationMs: sqliteInteger("duration_ms").notNull(),
  });
}

function postgresPatches(name: string) {
  return pgTable(name, {
    name: pgText("name").primaryKey(),
    appliedAt: timestamp("applied_at", { withTimezone: true }).notNull(),
    durationMs: pgInteger("duration_ms").notNull(),
  });
}

/** The patch table of a SQLite database. */
export type SQLitePatchTable = ReturnType<typeof sqlitePatches>;
/** The patch table of a Postgres database. */
export type PostgresPatchTable = ReturnType<typeof postgresPatches>;
/** A patch table, made by `patchTable`. */
export type PatchTable = SQLitePatchTable | PostgresPatchTable;

/**
 * The patch table: one row per applied patch, with its name, when it was
 * applied and how long it took. `runPatches` reads it to skip what has run.
 *
 * `runPatches` creates the table when it is missing, so declaring it is
 * optional. Declare it to have drizzle-kit migrate it with the rest, or to
 * rename it: `runPatches` uses the patch table among the database's `tables`
 * when there is one, and `brick_patches` otherwise.
 *
 * @param engine - The database engine, `"sqlite"` or `"postgres"`.
 * @param options - `name` to call the table something other than `brick_patches`.
 * @returns A Drizzle table.
 * @example
 * export const patches = Brick.patchTable("postgres");
 * export const database = Brick.Database("shop", {
 *   postgres: process.env.DATABASE_URL!,
 *   tables: { users, patches },
 * });
 */
export function patchTable(
  engine: "sqlite",
  options?: { name?: string },
): SQLitePatchTable;
export function patchTable(
  engine: "postgres",
  options?: { name?: string },
): PostgresPatchTable;
export function patchTable(
  engine: "sqlite" | "postgres",
  options: { name?: string } = {},
): PatchTable {
  const name = options.name ?? "brick_patches";
  const table =
    engine === "sqlite" ? sqlitePatches(name) : postgresPatches(name);
  Object.defineProperty(table, PATCHES, { value: true });
  return table;
}

/** Whether a value is a table made by `patchTable`. */
export function isPatchTable(value: unknown): value is PatchTable {
  return typeof value === "object" && value !== null && PATCHES in value;
}
