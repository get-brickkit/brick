import { join } from "node:path";
import type { BunPlugin } from "bun";

/** The files of Effect that hold a text below, and the folder of their package. */
const FILES =
  /^(.*[\\/]node_modules[\\/]effect)[\\/]dist[\\/](?:internal[\\/]effect|Redactable)\.js$/;

/**
 * Bun leaves out of an executable what the code cannot reach, and keeps almost
 * everything for a name that it knows only when the program runs.
 * https://github.com/oven-sh/bun/issues/51884: a `getBuiltinModule` call is
 * such a name to it, though its argument is a text. A static import is not.
 */
const ASYNC_RESOURCE = {
  text: 'globalThis.process?.getBuiltinModule?.("node:async_hooks")?.AsyncResource',
  value: "BrickAsyncResource",
  // At the end, so every line of the file keeps its number. An import is read first wherever it stands.
  added:
    '\nimport { AsyncResource as BrickAsyncResource } from "node:async_hooks";\n',
};

/**
 * https://github.com/Effect-TS/effect/issues/12640: the key of the running
 * fiber is a constant, which a bundle can turn into a `var`. Written out, it is
 * what makes `build.bundle` give a smaller executable on Linux too: measured
 * with Bun 1.5.0 on arm64, for a small app, one with SQLite and one with
 * Postgres. Without it the bundled file of each was larger.
 */
const KEY = '"~effect/Fiber/currentFiber"';
const KEY_DECLARED = `export const currentFiberTypeId = ${KEY};`;
const KEY_READ = "globalThis[currentFiberTypeId]";

/**
 * `source`, a file of Effect, with the two written so that Bun can read them.
 * Without the exact texts it is returned as it is, so an Effect that changed
 * them builds as before. `redactable` is the file of the same Effect that
 * declares the key: a key of another value is never replaced with this one.
 */
export function writtenOut(source: string, redactable: string): string {
  let out = source;
  if (out.includes(ASYNC_RESOURCE.text))
    out =
      out.replaceAll(ASYNC_RESOURCE.text, ASYNC_RESOURCE.value) +
      ASYNC_RESOURCE.added;
  if (redactable.includes(KEY_DECLARED))
    out = out.replaceAll(KEY_READ, `globalThis[${KEY}]`);
  return out;
}

/** `writtenOut` for the files of `effect` that a build loads. It stands behind the app's plugins, so theirs win. */
export const effectLiterals: BunPlugin = {
  name: "brick:effect-literals",
  setup(build) {
    build.onLoad({ filter: FILES }, async ({ path }) => {
      const [, root] = FILES.exec(path)!;
      const source = await Bun.file(path).text();
      const redactable = Bun.file(join(root!, "dist/Redactable.js"));
      const contents = writtenOut(
        source,
        (await redactable.exists()) ? await redactable.text() : "",
      );
      return contents === source ? undefined : { contents, loader: "js" };
    });
  },
};
