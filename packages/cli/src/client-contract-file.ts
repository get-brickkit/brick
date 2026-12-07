import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { generateClientContract } from "./client-contract";
import { loadBrickApp } from "./app-entry";
import { requireBrickApp } from "./app-guard";

/** Generate a client contract without loading Vite or starting a server. */
export async function writeClientContract(entry: string, output: string) {
  checkContractOutput(entry, output);
  await writeAppContract(await loadBrickApp(entry), entry, output);
  return resolve(output);
}

function checkContractOutput(entry: string, output: string) {
  if (resolve(output) === resolve(entry))
    throw new Error("Brick: contract output must not overwrite the app entry.");
}

/** Write the browser contract of the entry's `app` to `output`. */
export async function writeAppContract(
  app: unknown,
  entry: string,
  output: string,
) {
  checkContractOutput(entry, output);
  await writeFileIfChanged(
    resolve(output),
    generateClientContract(requireBrickApp(app), {
      serverTypes: resolvesEffect(dirname(resolve(output))),
    }),
  );
}

/** Whether a file in `directory` can load the types of `@brickkit/core`, which need `effect`: a package up the tree installed it. */
function resolvesEffect(directory: string): boolean {
  for (let dir = directory; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules/effect/package.json"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** Begins the name of the temporary file `writeFileIfChanged` renames into place; watchers skip it. */
export const TEMPORARY_FILE_PREFIX = ".brick-write-";

/** Atomically replace a generated file whose text changed, leaving it (and its timestamp) alone otherwise. */
export async function writeFileIfChanged(output: string, source: string) {
  const previous = await readFile(output, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (previous !== source) {
    await mkdir(dirname(output), { recursive: true });
    const temporary = join(
      dirname(output),
      `${TEMPORARY_FILE_PREFIX}${randomUUID()}.tmp`,
    );
    try {
      await writeFile(temporary, source, { flag: "wx" });
      await rename(temporary, output);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
