import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type * as Brick from "@brickkit/core";
import { isCrudEvent } from "./protocol";
import { loadBrickApp } from "./app-entry";
import type { LintSeverity, LoadedConfig } from "./config";
import { APP_RULES } from "./lint/presets";
import { canFind, check as checkHost, hostOf, needsFrom } from "./host-check";
import type { Need } from "./host-check";
import { projectRules } from "./lint/project";
import { serviceFolders, type BrickSettings } from "./lint/ast";
import { runFileRules, type LintMessage } from "./lint/run";
import {
  DEFINITION_EXTENSIONS,
  DEFINITION_FILE,
  TEST_FILE,
  isTest,
} from "./definitions";
import { writeServiceManifest } from "./manifest";
import { code, coreCall } from "./source-edit";

const posix = (path: string) => path.split(sep).join("/");
const SOURCE = new Bun.Glob(
  `**/*.{${[...DEFINITION_EXTENSIONS, "cts"].join(",")}}`,
);

interface AppCheck {
  host: ReturnType<typeof hostOf>;
  settings: BrickSettings;
  root: string;
  entry: string;
  services: string;
  severity: (rule: string) => LintSeverity;
  ignored: (rel: string) => boolean;
}

/**
 * `brick lint`: the file rules through oxlint, then the app
 * rules against the loaded app. Prints `file:line:col` lines and returns the
 * exit code: 1 when anything is an error.
 */
export async function runLint(options: {
  entry?: string;
  project: LoadedConfig;
}): Promise<number> {
  const entry = options.entry ? resolve(options.entry) : options.project.entry;
  const project = { ...options.project, entry };
  const { root, services } = project;
  const { resolved, rules, settings, ignore } = projectRules(project);
  const messages = runFileRules({ root, rules, settings, ignore });
  const globs = ignore.map((pattern) => new Bun.Glob(pattern));
  if (existsSync(entry)) {
    if (project.file) await writeServiceManifest(project);
    messages.push(
      ...(await checkApp({
        host: hostOf(project.config.host),
        settings,
        root,
        entry,
        services,
        severity: (rule) => resolved[`brick/${rule}`] ?? "off",
        ignored: (rel) =>
          rel.split("/").includes("node_modules") ||
          globs.some((glob) => glob.match(rel)),
      })),
    );
  } else if (options.entry || project.file)
    throw new Error(`Brick: entry not found: ${entry}`);
  else
    console.warn(
      `Brick: ${posix(relative(root, entry))} not found, so the app rules were skipped; pass the entry: brick lint <entry>.`,
    );
  return report(messages);
}

function report(messages: LintMessage[]): number {
  messages.sort(
    (a, b) =>
      a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column,
  );
  for (const m of messages)
    console.log(
      `${m.file}:${m.line}:${m.column}  ${m.severity === "error" ? "error" : "warning"}  ${m.message}  ${m.rule}`,
    );
  const errors = messages.filter((m) => m.severity === "error").length;
  const warnings = messages.length - errors;
  console.log(
    messages.length
      ? `\n✖ ${messages.length} problem${messages.length === 1 ? "" : "s"} (${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"})`
      : "✔ No lint problems",
  );
  return errors > 0 ? 1 : 0;
}

/** Project source files, from the root, without tests, ignored and generated files. A service's own folder is no test folder, whatever its name. */
function sourceFiles(
  check: AppCheck,
  app: Brick.App,
  under = check.root,
): string[] {
  if (!existsSync(under)) return [];
  return [...SOURCE.scanSync({ cwd: under, onlyFiles: true })]
    .map((file) => resolve(under, file))
    .filter((file) => {
      const rel = posix(relative(check.root, file));
      const [folder, ...rest] = posix(relative(check.services, file)).split(
        "/",
      );
      const tested = serviceOfFolder(app, folder!) ? rest.join("/") : rel;
      return !check.ignored(rel) && !isTest(tested) && !rel.startsWith("dist/");
    });
}

function lineOf(source: string, index: number) {
  return source.slice(0, index).split("\n").length;
}

/** `severity` lowers one finding below that of its rule. */
type Add = (
  file: string,
  message: string,
  line?: number,
  severity?: "warn",
) => void;
type AppRule = (check: AppCheck, app: Brick.App, add: Add) => unknown;

/** Each app rule's check; a rule in APP_RULES without one fails to compile. */
const APP_CHECKS: Record<(typeof APP_RULES)[number], AppRule> = {
  "single-app-entry": singleAppEntry,
  "no-cross-service-tables": noCrossServiceTables,
  // Startup refuses duplicate names, so checkApp reports it when the app loads.
  "unique-names": () => {},
  "declared-events": declaredEvents,
  "declared-config": declaredConfig,
  "test-colocated": testColocated,
  host: hostCannotRun,
};

async function checkApp(check: AppCheck): Promise<LintMessage[]> {
  const messages: LintMessage[] = [];
  const message = (
    rule: string,
    severity: Exclude<LintSeverity, "off">,
    file: string,
    text: string,
    line = 1,
  ): LintMessage => ({
    file: posix(relative(check.root, file)),
    line,
    column: 1,
    rule: `brick/${rule}`,
    severity,
    message: text,
  });
  let app: Brick.App;
  try {
    app = await loadBrickApp(check.entry);
  } catch (error) {
    // An app that cannot start fails lint, even with unique-names off.
    if ((error as Error).name === "DuplicateNameError") {
      return [
        message("unique-names", "error", check.entry, (error as Error).message),
      ];
    }
    throw error;
  }
  for (const [rule, run] of Object.entries(APP_CHECKS)) {
    const severity = check.severity(rule);
    if (severity === "off") continue;
    await run(check, app, (file, text, line, lower) =>
      messages.push(message(rule, lower ?? severity, file, text, line)),
    );
  }
  return messages;
}

function singleAppEntry(check: AppCheck, app: Brick.App, add: Add) {
  let calls = 0;
  for (const file of sourceFiles(check, app)) {
    const source = readFileSync(file, "utf8");
    // shortcut: a text search for the calls of what the file imports as App.
    for (const match of code(source).matchAll(
      new RegExp(`${coreCall(source, "App")}\\s*\\(`, "g"),
    )) {
      if (file === check.entry && ++calls === 1) continue;
      add(
        file,
        file === check.entry
          ? "The entry calls Brick.App() more than once; keep one app."
          : `Brick.App() is called outside the entry (${posix(relative(check.root, check.entry))}); keep one app.`,
        lineOf(source, match.index),
      );
    }
  }
}

/** Which service owns each table: its resources' and registered tables, or a database it alone uses. */
function tableOwners(app: Brick.App) {
  const owners = new Map<unknown, string>();
  const users = new Map<Brick.AnyDatabaseHandle, string[]>();
  for (const service of app.definition.services) {
    for (const resource of service.listResources())
      owners.set(resource.table, service.name);
    const { database } = service;
    if (database)
      users.set(database, [...(users.get(database) ?? []), service.name]);
  }
  for (const [database, names] of users)
    if (names.length === 1)
      for (const table of Object.values(database.tables))
        if (!owners.has(table)) owners.set(table, names[0]!);
  return owners;
}

function serviceOfFolder(app: Brick.App, folder: string) {
  return app.definition.services.find((service) =>
    serviceFolders(service.name).includes(folder),
  )?.name;
}

// shortcut: a text search for static imports and re-exports; misses `import()`.
const IMPORT =
  /(?:import|export)\s+(type\s+)?([\w$]+\s*,?\s*)?(\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})?\s*from\s*["']([^"']+)["']/g;

async function noCrossServiceTables(check: AppCheck, app: Brick.App, add: Add) {
  const owners = tableOwners(app);
  for (const file of sourceFiles(check, app, check.services)) {
    const folder = posix(relative(check.services, file)).split("/")[0]!;
    const service = serviceOfFolder(app, folder);
    if (!service) continue;
    const message = (what: string, owner: string) =>
      `Service "${service}" imports ${what}, which "${owner}" owns. Call an action of "${owner}" instead (yield* someAction.run(input, ctx)), or listen to its events. If no action gives what you need, add one to "${owner}".`;
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(IMPORT)) {
      const [, typeOnly, defaultName, rest, specifier] = match;
      if (typeOnly || !specifier!.startsWith(".")) continue;
      let target: string;
      try {
        target = Bun.resolveSync(specifier!, dirname(file));
      } catch {
        continue;
      }
      const line = lineOf(source, match.index);
      const where = posix(relative(check.services, target)).split("/");
      const otherFolder =
        !where[0]!.startsWith("..") && where.length > 1 ? where[0] : undefined;
      if (
        otherFolder &&
        otherFolder !== folder &&
        DEFINITION_FILE.exec(basename(target))?.[2] === "table"
      ) {
        const owner = serviceOfFolder(app, otherFolder);
        add(
          file,
          owner
            ? message(basename(target), owner)
            : `Service "${service}" imports ${basename(target)} from ${otherFolder}/, which is not a service of this app. Move the table into the service that owns it, and call an action of that service from the others.`,
          line,
        );
        continue;
      }
      const module: Record<string, unknown> = await import(target).catch(
        () => ({}),
      );
      const names: string[] = [];
      if (defaultName?.trim()) names.push("default");
      if (rest?.startsWith("*")) names.push(...Object.keys(module));
      else if (rest)
        for (const part of rest.slice(1, -1).split(",")) {
          const name = part.trim().split(/\s+as\s+/)[0]!;
          if (name && !name.startsWith("type ")) names.push(name);
        }
      for (const name of names) {
        const owner = owners.get(module[name]);
        if (owner && owner !== service)
          add(
            file,
            message(
              name === "default" ? basename(target) : `the table "${name}"`,
              owner,
            ),
            line,
          );
      }
    }
  }
}

function declaredEvents(check: AppCheck, app: Brick.App, add: Add) {
  for (const service of app.definition.services) {
    // No catalog: any name goes.
    if (!service.hasCatalog) continue;
    const names = new Set(Object.values(service.events).map((e) => e.name));
    const resources = service.listResources().map((r) => r.name);
    const declared = (name: string) =>
      names.has(name) || isCrudEvent(name, resources);
    for (const action of service.listActions())
      for (const name of action.config.emits ?? [])
        if (!declared(name))
          add(
            check.entry,
            `Action "${service.name}.${action.name}" emits "${name}", which is not in ${service.name}'s event catalog.`,
          );
    const folder = serviceFolders(service.name)
      .map((name) => resolve(check.services, name))
      .find(existsSync);
    for (const file of folder ? sourceFiles(check, app, folder) : []) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(
        /emitEvent\s*\(\s*["'`]([^"'`]+)["'`]/g,
      ))
        if (!declared(match[1]!))
          add(
            file,
            `"${match[1]}" is not in ${service.name}'s event catalog.`,
            lineOf(source, match.index),
          );
    }
  }
}

/** The variables Brick checks at startup, asked of the app's own core. */
async function listedConfig(check: AppCheck, app: Brick.App) {
  const host: typeof import("@brickkit/core/host") = await import(
    Bun.resolveSync("@brickkit/core/host", dirname(check.entry))
  );
  return host.needsOf(app).configs.flatMap(host.configNames);
}

/** Bundles the app, so that one file holds each `Config` with all that uses it, and lints that file. */
async function declaredConfig(check: AppCheck, app: Brick.App, add: Add) {
  const listed = await listedConfig(check, app);
  const bundle = await Bun.build({
    entrypoints: [check.entry],
    root: check.root,
    target: "bun",
    packages: "external",
    sourcemap: "external",
    // Bun would pick a side of `NODE_ENV === "production" ? Live : Dev`, and what depends on it is not certain.
    define: {
      "process.env.NODE_ENV": "process.env.NODE_ENV",
      "process.env.BUN_ENV": "process.env.BUN_ENV",
    },
    throw: false,
  });
  const [output] = bundle.outputs;
  if (!bundle.success || !output?.sourcemap) return;
  const directory = mkdtempSync(join(tmpdir(), "brick-lint-app-"));
  let names: Set<string>;
  try {
    const file = join(directory, "app.js");
    writeFileSync(file, await output.text());
    const messages = runFileRules({
      root: check.root,
      rules: { "brick/declared-config": "warn" },
      settings: { ...check.settings, listedConfig: listed },
      file,
    });
    names = new Set(
      messages
        .filter(({ rule }) => rule === "brick/declared-config")
        .map(({ message }) => message),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  if (names.size === 0) return;
  const { sources } = (await output.sourcemap.json()) as { sources: string[] };
  const bundled = new Set(sources.map((source) => resolve(source)));
  const files = sourceFiles(check, app).filter((file) => bundled.has(file));
  for (const name of names)
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const at = source.search(new RegExp(`(["'\`])${RegExp.escape(name)}\\1`));
      if (at === -1) continue;
      add(
        file,
        `The app reads ${name}, but its check at startup does not know of it. List this Config in \`Brick.App({ config })\`, or in the \`config\` of the service or plugin that reads it.`,
        lineOf(source, at),
      );
      break;
    }
}

function testColocated(check: AppCheck, app: Brick.App, add: Add) {
  for (const file of sourceFiles(check, app, check.services)) {
    const match = DEFINITION_FILE.exec(basename(file));
    if (match?.[2] !== "action" && match?.[2] !== "command") continue;
    const tested = readdirSync(dirname(file)).some(
      (sibling) =>
        TEST_FILE.test(sibling) && sibling.replace(TEST_FILE, "") === match[1],
    );
    if (!tested)
      add(file, `${basename(file)} has no ${match[1]}.test.ts beside it.`);
  }
}

/** The calls that define what a finding of `brick/host` names, the most telling first. */
function definedAs({ kind, name }: Need): RegExp[] {
  const quoted = name && `(["'\`])${RegExp.escape(name)}\\1`;
  const property = new RegExp(`\\bname\\s*:\\s*${quoted}`);
  switch (kind) {
    case "database":
      return [new RegExp(`\\bDatabase\\(\\s*${quoted}`)];
    case "files":
      return [new RegExp(`\\bFiles\\(\\s*${quoted}`), /\blocal\s*:/];
    case "memory":
    case "listenerMemory":
    case "values":
      return [/\bmemory\s*\(/];
    case "storage":
    case "listenerStorage":
      return [/\brateLimit\s*:/, /\breplay\s*:/];
    case "background":
      return [/\bbackground\s*\(/];
    case "engine":
      return [/\bworkflowEngine\s*\(/];
    case "schedule":
      return [
        // `schedule(orders, {`: the service comes first.
        new RegExp(
          `\\bschedule\\(\\s*[\\w$.]+\\s*,\\s*\\{\\s*${property.source}`,
        ),
        property,
      ];
    case "listener":
      return [
        new RegExp(`\\.listener\\(\\s*\\{\\s*${property.source}`),
        property,
      ];
    case "connection":
      return [new RegExp(`\\bDatabase\\(\\s*${quoted}`)];
    case "redis":
      return [/\bredis\s*\(/];
    case "redisBroker":
      return [/\bredisBroker\s*\(/];
    case "socket":
    case "rawSocket":
    case "broker":
      return [
        new RegExp(
          `\\b(?:socket|rawSocket)\\(\\s*[\\w$.]+\\s*,\\s*\\{\\s*${property.source}`,
        ),
        property,
      ];
    case "workflow":
      return [property];
  }
}

async function hostCannotRun(check: AppCheck, app: Brick.App, add: Add) {
  if (!canFind(check.host)) return;
  const found = checkHost(await needsFrom(app, check.entry), check.host);
  const files = found.length
    ? sourceFiles(check, app).map((file) => ({
        file,
        source: readFileSync(file, "utf8"),
      }))
    : [];
  for (const { level, text, need } of found) {
    // The service's own folder first: two services may give a name to their own.
    const folders = need.service
      ? serviceFolders(need.service).map(
          (folder) => resolve(check.services, folder) + sep,
        )
      : [];
    const own = (file: string) =>
      folders.some((folder) => file.startsWith(folder));
    // Every pattern in the service's files, then every pattern in the others.
    const groups = [
      files.filter(({ file }) => own(file)),
      files.filter(({ file }) => !own(file)),
    ];
    let at: [string, number] = [check.entry, 1];
    search: for (const group of groups)
      for (const pattern of definedAs(need))
        for (const { file, source } of group) {
          const index = source.search(pattern);
          if (index === -1) continue;
          at = [file, lineOf(source, index)];
          break search;
        }
    add(at[0], text, at[1], level === "warning" ? "warn" : undefined);
  }
}
