// Bundles the tutorial worker: repo core + effect + drizzle + wa-sqlite, with browser shims for the node builtins core imports.
// `bun tutorial-runtime/build.ts [outdir]` writes worker.js and wa-sqlite.wasm (default: public/tutorial-runtime).
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const here = import.meta.dir;
const www = dirname(here);
const shims = join(here, "shims");

const builtins: Record<string, string> = {
  "node:crypto": "node-crypto.js",
  "node:fs": "node-fs.js",
  "node:fs/promises": "node-fs-promises.js",
  "node:path": "node-path.js",
  "node:url": "node-url.js",
  "node:util": "node-util.js",
  "node:async_hooks": "node-async_hooks.js",
  "node:net": "node-net.js",
};

const fromWww = (specifier: string) => Bun.resolveSync(specifier, www);

const browserShims: Bun.BunPlugin = {
  name: "brick-browser-shims",
  setup(build) {
    build.onResolve({ filter: /^node:/ }, ({ path }) => {
      if (!builtins[path])
        throw new Error(`The tutorial worker has no browser shim for ${path}`);
      return { path: join(shims, builtins[path]) };
    });
    // The repo's source, not its dist, so the worker never lags the framework.
    build.onResolve({ filter: /^@brickkit\/core$/ }, () => ({
      path: join(www, "../packages/core/src/index.ts"),
    }));
    build.onResolve({ filter: /^@brickkit\/core\/part$/ }, () => ({
      path: join(www, "../packages/core/src/part-entry.ts"),
    }));
    build.onResolve({ filter: /^@brickkit\/schedules$/ }, () => ({
      path: join(www, "../packages/schedules/src/index.ts"),
    }));
    // db.ts loads the Bun SQLite client, and drizzle's session and codecs for it; the wasm ones have the same shape.
    build.onResolve(
      { filter: /^@effect\/sql-sqlite-bun\/SqliteClient$/ },
      () => ({
        path: join(shims, "sqlite-client.js"),
      }),
    );
    build.onResolve(
      { filter: /^(@effect\/sql-pg\/|drizzle-orm\/effect-postgres\/)/ },
      () => ({ path: join(shims, "no-postgres.js") }),
    );
    build.onResolve({ filter: /^drizzle-orm\/effect-sqlite-bun\// }, () => ({
      path: join(shims, "drizzle-sqlite.js"),
    }));
  },
};

/** Build the worker into `outdir`, which is emptied first. */
export async function buildRuntime(outdir: string): Promise<void> {
  rmSync(outdir, { recursive: true, force: true });
  mkdirSync(outdir, { recursive: true });
  const result = await Bun.build({
    entrypoints: [join(here, "worker.ts")],
    outdir,
    target: "browser",
    format: "esm",
    minify: true,
    plugins: [browserShims],
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("The tutorial worker did not build");
  }
  const sqliteWasm = Bun.resolveSync(
    "@effect/wa-sqlite/dist/wa-sqlite.wasm",
    dirname(fromWww("@effect/sql-sqlite-wasm/SqliteClient")),
  );
  cpSync(sqliteWasm, join(outdir, "wa-sqlite.wasm"));
}

if (import.meta.main) {
  const outdir = process.argv[2] ?? join(www, "public/tutorial-runtime");
  await buildRuntime(outdir);
  console.log(`Built the tutorial runtime in ${outdir}`);
}
