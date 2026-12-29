import { expect, it } from "bun:test";
import type { BunPlugin } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statSync } from "node:fs";
import { bunFeatures } from "../src/bun-features";
import type { CompileTrim } from "../src/config";
import { CLI, freePort, tempProject, waitFor } from "./helpers";

/** What is suggested for an app of these files, whose entry is `app.ts`. */
async function suggested(
  files: Record<string, string>,
  trim: CompileTrim = {},
  plugins: BunPlugin[] = [],
) {
  const dir = await mkdtemp(join(tmpdir(), "bun-features-"));
  for (const [file, text] of Object.entries(files))
    await Bun.write(join(dir, file), text);
  const features = bunFeatures(trim);
  await Bun.build({
    entrypoints: [join(dir, "app.ts")],
    target: "bun",
    external: ["bun:*"],
    plugins: [features.plugin, ...plugins],
  });
  await rm(dir, { recursive: true });
  return features.unnamed();
}

const all = await suggested({ "app.ts": "export default 1;" });

/** The names that `files` take off the list. */
async function named(files: Record<string, string>) {
  const left = await suggested(files);
  return all.filter((feature) => !left.includes(feature));
}

const app = (code: string) => named({ "app.ts": code });

/** The features that a `Bun.<name>` can be. */
const EVERY_BUN = ["ffi", "image", "color", "shell", "archive", "diff", "sql"];

it("lists every feature for an app that names none, the largest first", () => {
  expect(all).toEqual([
    "ffi",
    "image",
    "temporal",
    "color",
    "html-rewriter",
    "shell",
    "http3",
    "archive",
    "diff",
    "sql",
  ]);
});

it.each([
  ['Bun.color("red", "css")', ["color"]],
  ['globalThis.Bun?.diff("a", "b");', ["diff"]],
  ['export default Bun["color"];', ["color"]],
  ["export default Bun.$`ls`;", ["shell"]],
  [
    "const { Archive, $: run } = Bun;\nexport default [Archive, run];",
    ["shell", "archive"],
  ],
  ['import { $, SQL } from "bun";\nexport default [$, SQL];', ["shell", "sql"]],
  ['export default Bun["$"];', ["shell"]],
  ['export default Bun?.["$"];', ["shell"]],
  ['const { $ } = require("bun");\nexport default $;', ["shell"]],
  ['export default (await import("bun")).$;', ["shell"]],
  ['export default require("bun").$;', ["shell"]],
  ['export { $ as run, sql } from "bun";', ["shell", "sql"]],
  ['import { $ as run } from "bun";\nexport default run;', ["shell"]],
  ['export const { SQL } = await import("bun");', ["sql"]],
  ["export default Bun.postgres;", ["sql"]],
  ["export default (g: any) => g.Bun.color;", ["color"]],
  ["export default (at: any) => at.toTemporalInstant();", ["temporal"]],
  ["export default (blob: any) => blob.image?.();", ["image"]],
  // What only runs in production, or outside a browser, runs in the executable.
  [
    'export default process.env.NODE_ENV === "production" ? new Bun.SQL("") : 1;',
    ["sql"],
  ],
  ['if (!process.browser) Bun.color("red", "css");', ["color"]],
  ["export default (blob: Blob) => (blob as any).image();", ["image"]],
  ["export default new HTMLRewriter();", ["html-rewriter"]],
  // A computed name of a global is a text somewhere.
  ['export default (globalThis as any)["Temporal"];', ["temporal"]],
  ['import { dlopen } from "bun:ffi";\nexport default dlopen;', ["ffi"]],
  // The three ways to HTTP/3.
  ["export default { fetch: () => new Response(), http3: true };", ["http3"]],
  ['export default () => fetch("https://a", { protocol: "h3" });', ["http3"]],
  ['export default () => import("node:quic");', ["http3"]],
])("sees %j", async (code, features) => {
  expect((await app(code)).sort()).toEqual([...features].sort());
});

it("counts what only a dependency names", async () => {
  expect(
    await named({
      "app.ts": 'export { run } from "dep";',
      "node_modules/dep/index.js":
        "export const run = () => Bun.sql`select 1`;",
    }),
  ).toEqual(["sql"]);
});

it("reads what `bun build --format=cjs` and other bundlers write", async () => {
  const dependency = (code: string) =>
    named({
      "app.ts": 'import * as dep from "dep";\nexport default dep;',
      "node_modules/dep/index.js": code,
    });
  // The whole file is one function, which nothing in it calls.
  expect(
    await dependency(`// @bun @bun-cjs
(function(exports, require, module, __filename, __dirname) {exports.red = () => Bun.color("red", "css");})
`),
  ).toEqual(["color"]);
  // A `require` that a bundler named, as esbuild and rolldown do.
  expect(
    await dependency(`import { createRequire } from "node:module";
var __require = createRequire(import.meta.url);
var { diff } = __require("bun");
export { diff };`),
  ).toContain("diff");
});

it("reads a long text in a moment, and no data", async () => {
  const start = performance.now();
  expect(await app(`export default "${"0a".repeat(100_000)}";`)).toEqual([]);
  // It took over 30 seconds.
  expect(performance.now() - start).toBeLessThan(5_000);
  expect(
    await named({
      "app.ts": 'import about from "./about.json";\nexport default about;',
      "about.json": '{ "description": "Tools for Node, Bun and Deno" }',
    }),
  ).toEqual([]);
});

// What is used of it may then stand anywhere, under any name.
it.each([
  'export default require("bun").default;',
  'export default (await import("bun")).default.sql;',
  "export default (name: string) => (Bun as any)[name];",
  "export default (name: string) => (Bun as any)?.[name];",
  "export const bun = Bun;",
  "const b = Bun;\nexport default b;",
  "export default (make: any) => make(Bun);",
  "export default (make: any) => make(globalThis.Bun);",
  "export default { Bun };",
  "const { sql, ...rest } = Bun;\nexport default [sql, rest];",
  'export * from "bun";',
  'export * as b from "bun";',
  'import * as b from "bun";\nexport default b;',
  'import b from "bun";\nexport default b;',
  'module.exports = require("bun");',
  'export default await import("bun");',
  'export default () => import("bun").then((b) => b.diff);',
])("takes %j for each feature of Bun", async (code) => {
  expect(await app(code)).toEqual(EVERY_BUN);
});

it("sees a use of Bun that one file passes on to another", async () => {
  expect(
    await named({
      "app.ts":
        'import { bun } from "./bun";\nexport default bun.diff.lines("a", "b");',
      "bun.ts": "export const bun = Bun;",
    }),
  ).toEqual(EVERY_BUN);
});

it("does not count comments, types, prose or the end of a regular expression", async () => {
  expect(
    await app(`/** Unlike Bun.sql, http3 and Temporal. */
import type { SQL } from "bun";
export const message = "Serve it with Bun or Node's server";
export const trim = (path: string, query: SQL) => path.replace(/%.*$/, "") + query + \`\${path}\`;
export const plugins = "must list Bun plugins, or Node, Bun, or Deno";
export const isBun = "Bun" in globalThis || typeof globalThis.Bun !== "undefined";
export default typeof Bun;`),
  ).toEqual([]);
});

it("reads no asset, and takes a module that only a plugin of the app has for an empty file", async () => {
  expect(
    await named({
      "app.ts":
        'import file from "./data.bin" with { type: "file" };\nexport default file;',
      "data.bin": "Bun.sql",
    }),
  ).toEqual([]);
  const path = join(tmpdir(), "bun-features-no-such-file.ts");
  const virtual: BunPlugin = {
    name: "app",
    setup(build) {
      build.onResolve({ filter: /^virtual$/ }, () => ({ path }));
      build.onLoad({ filter: /no-such-file/ }, () => ({
        contents: "export default 1;",
        loader: "ts",
      }));
    },
  };
  expect(
    await suggested({ "app.ts": 'export { default } from "virtual";' }, {}, [
      virtual,
    ]),
  ).toEqual(all);
});

it("does not suggest what build.trim already names, or anything with the interpreter", async () => {
  const files = { "app.ts": "export default 1;" };
  const left = await suggested(files, {
    allow: ["sql"],
    remove: ["native-code", "diff"],
  });
  expect(left).toEqual(
    all.filter((name) => !["sql", "diff", "ffi"].includes(name)),
  );
  // The executable then runs code that no build reads.
  expect(await suggested(files, { allow: ["interpreter"] })).toEqual([]);
});

/** Uses what a server does: SQLite, `fetch`, `node:http` and a socket. */
const SERVER = `import * as Brick from "@brickkit/core";
import { Database } from "bun:sqlite";
import { Effect, Schema } from "effect";
import { createServer, get } from "node:http";
import { connect, createServer as listener } from "node:net";
const main = Brick.Service("main");
const uses = async () => {
  const rows = new Database(":memory:").query("select 1 as one").all();
  const web = createServer((_, response) => response.end("web"));
  await new Promise<void>((done) => web.listen(0, done));
  const url = "http://localhost:" + (web.address() as { port: number }).port;
  const fetched = await (await fetch(url)).text();
  const got = await new Promise<string>((done) => get(url, (response) => response.on("data", (data) => done(String(data)))));
  web.close();
  const tcp = listener((socket) => socket.end("tcp"));
  await new Promise<void>((done) => tcp.listen(0, done));
  const read = await new Promise<string>((done) => connect((tcp.address() as { port: number }).port).on("data", (data) => done(String(data))));
  tcp.close();
  return { rows: rows.length, fetched, got, read };
};
main.action({ name: "uses", method: "GET", path: "/uses", public: true,
  output: Schema.Struct({ rows: Schema.Number, fetched: Schema.String, got: Schema.String, read: Schema.String }),
  execute: () => Effect.promise(uses) });
// Named, so not suggested.
if (process.env.NEVER) Bun.color("red", "css");
export default Brick.App({ services: [main], requestLogging: false });
`;

/** Writes down what `brick build` gives Bun's compiler. */
const RECORD = `const build = Bun.build;
Bun.build = (async (config: Bun.BuildConfig) => {
  if (typeof config.compile === "object") await Bun.write("trim.json", JSON.stringify(config.compile.trim));
  return build(config);
}) as typeof Bun.build;
`;

it("brick build --compile suggests what to remove, and only says it: following it makes a smaller server that works", async () => {
  const dir = await tempProject("compile-suggested");
  await Bun.write(join(dir, "app.ts"), SERVER);
  await Bun.write(join(dir, "record.ts"), RECORD);
  const build = async (trim: object) => {
    await Bun.write(
      join(dir, "brick.config.ts"),
      `export default { entry: "app.ts", build: { compile: true, trim: ${JSON.stringify(trim)} } };`,
    );
    const child = Bun.spawn(
      [process.execPath, "--preload", "./record.ts", CLI, "build"],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const size = statSync(join(dir, "dist/brick/server")).size;
    const port = freePort();
    const server = Bun.spawn([join(dir, "dist/brick/server")], {
      cwd: dir,
      env: { PATH: "/usr/bin:/bin", PORT: String(port) },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      let answer: unknown;
      await waitFor(async () => {
        const response = await fetch(
          `http://localhost:${port}/api/main/uses`,
        ).catch(() => undefined);
        answer = await response?.json();
        return response;
      });
      expect(answer).toMatchObject({
        rows: 1,
        fetched: "web",
        got: "web",
        read: "tcp",
      });
    } finally {
      server.kill();
      await server.exited;
    }
    const line = /features of Bun: (.*?)\. Name them/.exec(stdout);
    return {
      size,
      stdout,
      suggested: line?.[1]!.split(", ") ?? [],
      given: await Bun.file(join(dir, "trim.json")).json(),
    };
  };

  const first = await build({});
  expect(first.suggested).toContain("html-rewriter");
  expect(first.suggested).not.toContain("color");
  expect(first.stdout).toContain("ERR_FEATURE_REMOVED, so test the executable");
  // It is told, and not done.
  expect(first.given).toEqual({
    allow: [],
    remove: ["bundler", "interpreter", "inspector"],
  });

  const second = await build({ remove: first.suggested });
  expect(second.suggested).toEqual([]);
  expect(second.size).toBeLessThan(first.size);
}, 360_000); // Two compiles, each up to a minute on a slow CI runner.
