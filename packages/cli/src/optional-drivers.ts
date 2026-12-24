import { dirname } from "node:path";
import type { BunPlugin } from "bun";

/** `@brickkit/core`'s optional database drivers, each with the drizzle module that wraps it. */
const OPTIONAL_DRIVERS = [
  ["@effect/sql-sqlite-bun", "drizzle-orm/effect-sqlite-bun"],
  ["@effect/sql-pg", "drizzle-orm/effect-postgres"],
] as const;

const MISSING = "brick-missing-driver";

const optionalDrivers = (
  missing: (
    path: string,
  ) => { path: string } & ({ external: true } | { namespace: string }),
): BunPlugin => ({
  name: "brick:optional-drivers",
  setup(build) {
    build.onLoad({ filter: /.*/, namespace: MISSING }, ({ path }) => ({
      contents: `throw Object.assign(new Error(${JSON.stringify(`Cannot find package '${path}'`)}), { code: "ERR_MODULE_NOT_FOUND" });\nexport {};`,
      loader: "js",
    }));
    build.onResolve(
      {
        filter:
          /^(@effect\/sql-(pg|sqlite-bun)|drizzle-orm\/effect-(postgres|sqlite-bun))(\/|$)/,
      },
      (args) => {
        const [driver] = OPTIONAL_DRIVERS.find((names) =>
          names.some(
            (name) => args.path === name || args.path.startsWith(`${name}/`),
          ),
        )!;
        try {
          Bun.resolveSync(driver, dirname(args.importer));
          return undefined;
        } catch {
          return missing(args.path);
        }
      },
    );
  },
});

/**
 * `@brickkit/core` imports a database driver only for the engine the app
 * uses. A driver the app has installed is bundled; one it has not, with its
 * drizzle module, stays an import the server never runs.
 */
export const optionalDriversAtRunTime = optionalDrivers((path) => ({
  path,
  external: true,
}));

/**
 * The same for a compiled executable, which can load nothing at run time: a
 * driver that is not installed throws as a missing package does. An external
 * import would also keep every Bun API in the executable.
 */
export const missingDriversThrow = optionalDrivers((path) => ({
  path,
  namespace: MISSING,
}));
