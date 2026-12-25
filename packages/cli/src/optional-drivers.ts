import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BunPlugin } from "bun";

const MISSING = "brick-missing-driver";

/**
 * `@brickkit/core` imports a database driver only for the engine the app uses,
 * and a bundler leaves the import of one that is not installed as it is. Where
 * there is no `node_modules`, Bun then downloads the latest version of it, with
 * an `effect` of its own. In a compiled executable, any external import would
 * keep every Bun API. So such a driver throws, as a missing package does.
 */
export const missingDriversThrow: BunPlugin = {
  name: "brick:missing-drivers",
  setup(build) {
    build.onLoad({ filter: /.*/, namespace: MISSING }, ({ path }) => ({
      contents: `throw Object.assign(new Error(${JSON.stringify(`Cannot find package '${path}'`)}), { code: "ERR_MODULE_NOT_FOUND" });\nexport {};`,
      loader: "js",
    }));
    build.onResolve(
      { filter: /^@effect\/sql-(pg|sqlite-bun)(\/|$)/ },
      ({ path, importer }) => {
        try {
          Bun.resolveSync(path, dirname(importer));
          return undefined;
        } catch {
          return { path, namespace: MISSING };
        }
      },
    );
  },
};

/** Whether a file belongs to `@brickkit/core`, by the nearest package.json: an app may have a `packages/core` of its own. */
function isCore(file: string): boolean {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest))
      // Bun accepts comments in package.json, which JSON.parse refuses.
      return (
        (Bun.JSONC.parse(readFileSync(manifest, "utf8")) as { name?: unknown })
          .name === "@brickkit/core"
      );
  }
  return false;
}

/**
 * SQLite's half of `@brickkit/core`, its framework tables and migrations, for
 * an executable without the SQLite driver, which opens no SQLite database. The
 * names stay, and throw when called.
 */
export const sqliteOutside: BunPlugin = {
  name: "brick:sqlite-outside",
  setup(build) {
    const driver = "@effect/sql-sqlite-bun";
    build.onResolve(
      { filter: /^drizzle-orm\/sqlite-core(\/|$)/ },
      ({ path, importer }) => {
        if (!isCore(importer)) return undefined;
        try {
          Bun.resolveSync(driver, dirname(importer));
          return undefined;
        } catch {
          return { path, namespace: "brick-sqlite" };
        }
      },
    );
    build.onLoad({ filter: /.*/, namespace: "brick-sqlite" }, () => ({
      contents: `const absent = () => { throw Object.assign(new Error("Cannot find package '${driver}'"), { code: "ERR_MODULE_NOT_FOUND" }); };
export class SQLiteTable { static [Symbol.for("drizzle:entityKind")] = "SQLiteTable"; }
export class SQLiteDialect { sqlToQuery() { absent(); } }
class Absent { constructor() { absent(); } }
export { Absent as SQLiteAsyncDatabase, Absent as SQLiteAsyncPreparedQuery, Absent as SQLiteAsyncSession, Absent as SQLiteAsyncTransaction };
export { absent as index, absent as integer, absent as migrate, absent as real, absent as sqliteTable, absent as text };`,
      loader: "js",
    }));
  },
};
