import { expect, it } from "bun:test";
import { dirname, join, resolve } from "node:path";
import type { BunPlugin } from "bun";
import { effectLiterals, writtenOut } from "../src/effect-literals";
import { tempDir } from "./helpers";

const BUILTIN =
  'globalThis.process?.getBuiltinModule?.("node:async_hooks")?.AsyncResource';
const KEY = '"~effect/Fiber/currentFiber"';
const DECLARED = `export const currentFiberTypeId = ${KEY};\n`;
const READ = "export const current = () => globalThis[currentFiberTypeId];\n";

/** The `effect` that `@brickkit/core` runs with here. */
const installed = dirname(
  Bun.resolveSync("effect", resolve(import.meta.dir, "../../core")),
);

it("writes out the two texts of the installed Effect", async () => {
  const redactable = await Bun.file(join(installed, "Redactable.js")).text();
  const update =
    "Effect changed its text. If it now has the literal or the static import, remove that replacement from src/effect-literals.ts; else update its text there.";
  for (const [file, text] of [
    ["internal/effect.js", BUILTIN],
    ["internal/effect.js", "globalThis[currentFiberTypeId]"],
    ["Redactable.js", "globalThis[currentFiberTypeId]"],
  ] as const) {
    const source = await Bun.file(join(installed, file)).text();
    expect(source, `${file}: ${update}`).toContain(text);
    expect(writtenOut(source, redactable), `${file}: ${update}`).not.toContain(
      text,
    );
  }
});

it("leaves a file as it is when its text or the key is not the one it knows", () => {
  const changed = `${DECLARED}const a = globalThis.process?.getBuiltinModule("node:async_hooks")?.AsyncResource;
const b = globalThis[fiberKey];\n`;
  expect(writtenOut(changed, DECLARED)).toBe(changed);
  // A new key is never replaced with the old one.
  const renamed = `export const currentFiberTypeId = "~effect/Fiber/running";\n${READ}`;
  expect(writtenOut(renamed, renamed)).toBe(renamed);
  // An Effect that writes the literal itself, with no constant left.
  const literal = `export const current = () => globalThis[${KEY}];\n`;
  expect(writtenOut(literal, literal)).toBe(literal);
});

/** The bundle of an app that imports `name`, a package made of `files`. */
async function built(
  name: string,
  files: Record<string, string>,
  plugins: BunPlugin[] = [],
) {
  const dir = tempDir("effect-literals");
  for (const [file, text] of Object.entries(files))
    await Bun.write(join(dir, "node_modules", name, file), text);
  await Bun.write(
    join(dir, "app.js"),
    `export * from "./node_modules/${name}/dist/internal/effect.js";`,
  );
  const { outputs, logs } = await Bun.build({
    entrypoints: [join(dir, "app.js")],
    target: "bun",
    plugins: [...plugins, effectLiterals],
  });
  expect(logs).toEqual([]);
  return outputs[0]!.text();
}

const files = (declared: string) => ({
  "dist/Redactable.js": `${declared}export const context = () => globalThis[currentFiberTypeId];\n`,
  "dist/internal/effect.js": `import { currentFiberTypeId } from "../Redactable.js";
export { context } from "../Redactable.js";
const AsyncResource = ${BUILTIN};
export const make = () => new AsyncResource("effect/Fiber");
${READ}`,
});

it("changes the files of the package effect only, and after the app's own plugins", async () => {
  const written = await built("effect", files(DECLARED));
  expect(written).toContain(`globalThis[${KEY}]`);
  // Neither that of effect.js, nor that of Redactable.js.
  expect(written).not.toContain("globalThis[currentFiberTypeId]");
  expect(written).not.toContain("getBuiltinModule");

  const other = await built("not-effect", files(DECLARED));
  expect(other).toContain("getBuiltinModule");
  expect(other).toContain("globalThis[currentFiberTypeId]");

  const own: BunPlugin = {
    name: "app",
    setup(build) {
      build.onLoad({ filter: /internal[\\/]effect\.js$/ }, () => ({
        contents: 'export const mine = "answered by the app";',
        loader: "js",
      }));
    },
  };
  expect(await built("effect", files(DECLARED), [own])).toContain(
    "answered by the app",
  );
});

it("builds an Effect that has the literal and no constant, and says nothing", async () => {
  const output = await built("effect", {
    "dist/internal/effect.js": `export const current = () => globalThis[${KEY}];\n`,
  });
  expect(output).toContain(`globalThis[${KEY}]`);
});
