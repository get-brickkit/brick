/**
 * Checks unpacked npm tarballs, whose folders are the arguments: the files are the ones we mean to ship, nothing runs at
 * install, source maps and code name no folder of the machine that built them, and the code imports only what the
 * package declares. check-packages.sh unpacks the tarballs, and looks for secrets in the same files.
 */
import { isBuiltin } from "node:module";
import { join, posix } from "node:path";

const DIST = /^dist\/(platform\/)?[\w.-]+\.(js|d\.ts)(\.map)?$/;
/** What each package ships besides package.json, README.md and LICENSE. A new kind of file is added here on purpose. */
const FILES: Record<string, RegExp[]> = {
  "@brickkit/alchemy": [DIST],
  "@brickkit/core": [DIST, /^dist\/skills\/brick\/[\w./-]+\.md$/],
  "@brickkit/files": [DIST],
  "@brickkit/schedules": [DIST],
  "@brickkit/sockets": [DIST],
  "@brickkit/telemetry": [DIST],
  "@brickkit/webhooks": [DIST],
  "@brickkit/workflows": [DIST],
  "@brickkit/cli": [
    DIST,
    /^bin\/brick\.js$/,
    /^dist\/lint\/[\w.-]+\.(js|d\.ts)(\.map)?$/,
    /^dashboard-dist\/[\w.-]+\.(js|css|json|woff2)$/,
    /^vite-client\.d\.ts$/,
    /^templates\/agent\/(\.mcp\.json|AGENTS\.md|CLAUDE\.md)$/,
    /^templates\/base\/(brick\.config\.ts|tsconfig\.json|README\.md|\.gitignore\.tmpl)$/,
    /^templates\/(base|postgres|sqlite)\/src\/[\w./-]+\.ts(\.tmpl)?$/,
    // The settings of a new app: made-up values for its own machine.
    /^templates\/(postgres|sqlite)\/\.env\.(example|test)$/,
    /^templates\/postgres\/(docker-compose\.yml|docker\/initdb\.d\/test-database\.sql)$/,
  ],
};
const ALWAYS = ["package.json", "README.md", "LICENSE"];
/** The files without which a package is broken, besides those that its "exports" name. */
const NEEDS: Record<string, string[]> = {
  "@brickkit/alchemy": ["dist/cloudflare.js"],
  "@brickkit/files": ["dist/index.js"],
  "@brickkit/schedules": ["dist/index.js"],
  "@brickkit/sockets": ["dist/index.js"],
  "@brickkit/telemetry": ["dist/index.js"],
  "@brickkit/webhooks": ["dist/index.js"],
  "@brickkit/workflows": ["dist/index.js"],
  "@brickkit/core": [
    "dist/index.js",
    "dist/client.js",
    "dist/skills/brick/SKILL.md",
  ],
  "@brickkit/cli": [
    "dist/index.js",
    "bin/brick.js",
    // The CLI loads these by their path.
    "dist/bin.js",
    "dist/serve.js",
    "dist/app-guard.js",
    "dist/dev-worker.js",
    "dashboard-dist/app.js",
    "dashboard-dist/app.css",
    "templates/base/src/app.ts",
  ],
};
const TEST = /[._](test|spec|bench)\.[cm]?[jt]sx?(\.map)?$/;
const HOME = /(?:\/Users|\/home|[A-Za-z]:\\+Users)[/\\]+[\w.-]+/;
/** All that @brickkit/core may need of an app: see "Rules for packages/core" in CLAUDE.md. */
const CORE_NEEDS = ["drizzle-orm", "effect"];

type Manifest = {
  name: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  exports?: Record<string, Record<string, string>>;
  imports?: Record<string, Record<string, string>>;
};

const packageOf = (specifier: string) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
const transpiler = new Bun.Transpiler({ loader: "js" });

/** Every problem of the package unpacked at `root`, and how many files it has. */
async function check(root: string) {
  const problems: string[] = [];
  const files = [
    ...new Bun.Glob("**/*").scanSync({
      cwd: root,
      dot: true,
      onlyFiles: false,
    }),
  ].sort();
  const manifest: Manifest = await Bun.file(join(root, "package.json")).json();
  const { name } = manifest;
  const folder = name.replace("@brickkit/", "");
  const expected = FILES[name];
  if (!expected)
    problems.push("package.json: scripts/ci/check-package.ts lists no files");

  const named = Object.values({ ...manifest.exports, ...manifest.imports })
    .flatMap((entry) => Object.values(entry))
    .map((path) => path.replace("./", ""));
  for (const path of new Set([...ALWAYS, ...(NEEDS[name] ?? []), ...named]))
    if (!files.includes(path)) problems.push(`${path}: missing`);

  for (const script of ["preinstall", "install", "postinstall"])
    if (manifest.scripts?.[script])
      problems.push(`package.json: "${script}" would run at every install`);

  const { dependencies, optionalDependencies, peerDependencies } = manifest;
  const declared = new Set([
    name,
    ...Object.keys({
      ...dependencies,
      ...optionalDependencies,
      ...peerDependencies,
    }),
  ]);
  const required = [...declared].filter(
    (dependency) =>
      dependency !== name &&
      !manifest.peerDependenciesMeta?.[dependency]?.optional,
  );
  if (name === "@brickkit/core")
    for (const dependency of required)
      if (!CORE_NEEDS.includes(dependency))
        problems.push(`package.json: core must not need ${dependency}`);

  let count = 0;
  for (const path of files) {
    const file = Bun.file(join(root, path));
    const stat = await file.stat();
    if (stat.isDirectory()) continue;
    count++;
    if (
      !stat.isFile() ||
      TEST.test(path) ||
      !(
        ALWAYS.includes(path) || expected?.some((pattern) => pattern.test(path))
      )
    )
      problems.push(`${path}: not a file this package ships`);
    if (path.endsWith(".woff2")) continue;

    const text = await file.text();
    const home = HOME.exec(text);
    if (home) problems.push(`${path}: names a private folder, ${home[0]}`);

    if (path.endsWith(".map"))
      for (const source of JSON.parse(text).sources as string[]) {
        const at = posix.join("packages", folder, posix.dirname(path), source);
        if (/^([a-z]+:|[/\\])/i.test(source) || !at.startsWith("packages/"))
          problems.push(`${path}: names a source outside packages, ${source}`);
      }

    if (path.startsWith("dist/") && path.endsWith(".js"))
      for (const { path: specifier, kind } of transpiler.scanImports(
        text.replace(/^#!.*/, ""),
      )) {
        const from = packageOf(specifier);
        // `#` names one of the package's own files, which its "imports" map.
        if (/^[./#]/.test(specifier) || isBuiltin(specifier)) continue;
        if (specifier === "bun" || specifier.startsWith("bun:")) continue;
        if (!declared.has(from))
          problems.push(`${path}: imports ${specifier}, which is not declared`);
        // An optional peer may be missing, so only a dynamic import can ask for it.
        else if (
          name === "@brickkit/core" &&
          kind === "import-statement" &&
          !CORE_NEEDS.includes(from)
        )
          problems.push(`${path}: core must not import ${specifier}`);
      }
  }
  return { name, count, problems };
}

const folders = process.argv.slice(2);
if (!folders.length)
  throw new Error("usage: check-package.ts <unpacked package>...");
let failed = false;
for (const folder of folders) {
  const { name, count, problems } = await check(folder);
  console.log(`${name}: ${count} files, ${problems.length} problems`);
  for (const problem of problems) {
    failed = true;
    console.log(`::error::${name}: ${problem}`);
  }
}
if (failed) process.exit(1);
