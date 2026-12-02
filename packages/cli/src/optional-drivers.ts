import { dirname } from "node:path";
import type { BunPlugin } from "bun";

/** `@brickkit/effect`'s optional database drivers, each with the drizzle module that wraps it. */
const OPTIONAL_DRIVERS = [
  ["@effect/sql-sqlite-bun", "drizzle-orm/effect-sqlite-bun"],
  ["@effect/sql-pg", "drizzle-orm/effect-postgres"],
] as const;

/**
 * `@brickkit/effect` imports a database driver only for the engine the app
 * uses. A driver the app has installed is bundled; one it has not, with its
 * drizzle module, stays an import the server never runs.
 */
export const optionalDriversAtRunTime: BunPlugin = {
  name: "brick:optional-drivers",
  setup(build) {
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
          return { path: args.path, external: true };
        }
      },
    );
  },
};
