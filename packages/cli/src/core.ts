import { createRequire } from "node:module";

type Core = typeof import("@brickkit/core");

let loaded: Core | undefined;

/**
 * `@brickkit/core`, loaded on first use. Only a core app needs it: its entry
 * has loaded it already. An Effect app's tree may hold drizzle-orm 1.0 and no
 * core, and core's entry imports drizzle 0.45 code, so nothing else in the CLI
 * may import it, not even statically. test/lazy-core.test.ts holds that.
 *
 * @throws When core is not installed, or does not load.
 */
export function loadCore(): Core {
  if (loaded) return loaded;
  try {
    return (loaded = createRequire(import.meta.url)("@brickkit/core") as Core);
  } catch (error) {
    throw new Error(
      `Brick: this app needs @brickkit/core, which could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
