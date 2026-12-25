import { dirname } from "node:path";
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
