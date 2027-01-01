// `bun run typecheck` reads the built types of the packages, as their users do. This says so when a build is missing.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { publishedPackages } from "./published-packages";

/** The files that the `exports` of a package name. */
const targets = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : Object.values((value ?? {}) as object).flatMap(targets);

/** The names of the packages whose build is not there, or not whole. */
export const notBuilt = (root?: string): string[] =>
  publishedPackages(root)
    .filter(({ file, data }) =>
      targets(data.exports).some(
        (path) => !path.includes("*") && !existsSync(join(dirname(file), path)),
      ),
    )
    .map(({ data }) => data.name);

if (import.meta.main) {
  const missing = notBuilt();
  if (missing.length) {
    console.error(
      `Run \`bun run build\` first. The type check reads the built types, and there is no whole build of ${missing.join(", ")}.`,
    );
    process.exit(1);
  }
}
