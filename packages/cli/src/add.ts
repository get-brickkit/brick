import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { kebabCase } from "@brickkit/core/client";
import { ConfigError, type LoadedConfig } from "./config";
import { check, hostOf, type Need } from "./host-check";
import {
  DEFINITION_EXTENSIONS,
  DEFINITION_FILE,
  RESOURCE_FOLDERS,
  RESOURCES_FOLDER,
  SERVICE_FOLDERS,
  TEST_FILE,
  type DefinitionKind,
} from "./definitions";
import { scanDefinitionFiles, writeServiceManifest } from "./manifest";
import {
  actionTest,
  pendingTest,
  templates,
  type Dialect,
  type Names,
  type Owner,
} from "./add-templates";
import {
  addImport,
  addToCall,
  callArguments,
  code,
  coreCall,
  coreNames,
  importOf,
  parses,
} from "./source-edit";

/** What `brick add` can write. A `DefinitionKind` each, so its folder and suffix come from the layout rules' own constants. */
export const ADD_KINDS = [
  "service",
  "action",
  "resource",
  "listener",
  "schedule",
  "workflow",
  "socket",
  "tool",
  "webhook",
  "command",
] as const satisfies readonly DefinitionKind[];
export type AddKind = (typeof ADD_KINDS)[number];

export interface AddOptions {
  service?: string;
  resource?: string;
  /** The event name a listener hears. */
  on?: string;
  /** `sqlite` gives a new service a database. */
  db?: string;
}

/** What adding a definition does, before it does it. */
export interface AddPlan {
  /** New files, by absolute path. */
  writes: { path: string; source: string }[];
  /** Existing files to change; `after` is missing when wiring them safely is not possible, and `hint` says what to add. */
  edits: { path: string; before: string; after?: string; hint: string }[];
  notes: string[];
}

const posix = (path: string) => path.split(sep).join("/");

/** `get-summary` and `GetSummary` become `getSummary`, and `HTTPServer` becomes `httpServer`. */
function camelCase(name: string): string {
  const [first = "", ...rest] = name.split(/[\s_-]+/).filter(Boolean);
  return [
    // A leading run of capitals is one word: `HTTPServer` is `http` and `Server`.
    first.replace(/^(?:[A-Z]+(?=[A-Z][a-z]|$|[^A-Za-z])|.)/, (run) =>
      run.toLowerCase(),
    ),
    ...rest.map((word) => word[0]!.toUpperCase() + word.slice(1)),
  ].join("");
}

/** Words that cannot be the name of a constant. */
const RESERVED = new Set(
  `arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally for function if implements import in Infinity instanceof interface let NaN new null package private protected public return static super switch this throw true try typeof undefined var void while with yield`.split(
    " ",
  ),
);

/** Names that the files `brick add` writes import from elsewhere: a constant of the same name would shadow them. */
const IMPORTED = [
  "Brick",
  "Config",
  "Effect",
  "Schema",
  "TestApp",
  "expect",
  "it",
  "pgTable",
  "sqliteTable",
  "text",
];

/** The shape of the event a listener hears: `orders.shipped`, `orders.*` or `*`. */
const EVENT_NAME = /^(?:\*|[A-Za-z][\w-]*(?:\.[A-Za-z][\w-]*)*(?:\.\*)?)$/;

/** Whether the app's package.json names the package: the nearest one, as the config may be in a folder below it. */
function dependsOn(root: string, name: string): boolean {
  const file = join(root, "package.json");
  if (existsSync(file))
    // Not parsed: Bun takes comments and trailing commas there, and `JSON.parse` does not.
    return new RegExp(`"${name}"\\s*:`).test(readFileSync(file, "utf8"));
  return dirname(root) !== root && dependsOn(dirname(root), name);
}

/** The import specifier of `target`, written in the file at `from`. */
function specifier(from: string, target: string): string {
  const path = posix(
    relative(dirname(from), target.replace(/\.[cm]?[jt]sx?$/, "")),
  );
  return path.startsWith(".") ? path : `./${path}`;
}

/** The first file in `dir` whose definition kind is `kind`. */
function definitionFile(dir: string, kind: DefinitionKind) {
  if (!existsSync(dir)) return undefined;
  const file = readdirSync(dir).find(
    (name) => DEFINITION_FILE.exec(name)?.[2] === kind,
  );
  return file && join(dir, file);
}

const folders = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];

/** The exported constant that is made with the call that `call` matches, in a definition file. */
function exported(
  file: string,
  call: (source: string) => string,
  what: string,
): string {
  const source = readFileSync(file, "utf8");
  const id = new RegExp(
    `export\\s+const\\s+([\\w$]+)\\s*=\\s*${call(source)}\\(`,
  ).exec(code(source))?.[1];
  if (!id)
    throw new ConfigError(
      `Brick: no \`export const <name> = ${what}\` in ${file}; export the ${what.split("(")[0]} so \`brick add\` can import it.`,
    );
  return id;
}

interface Located {
  /** Folder name. */
  name: string;
  /** The exported constant of its definition. */
  id: string;
  dir: string;
  file: string;
  /** The definition file's text, for a service. */
  source?: string;
}

function findService(
  project: LoadedConfig,
  wanted: string | undefined,
): Located {
  const names = folders(project.services).filter((name) =>
    definitionFile(join(project.services, name), "service"),
  );
  const list = names.join(", ");
  let name: string | undefined;
  if (wanted) {
    name = kebabCase(camelCase(wanted));
    if (!names.includes(name))
      throw new ConfigError(
        `Brick: no service "${wanted}" in ${rel(project, project.services)}/${list ? `; the services are ${list}` : "; add one with: brick add service <name>"}.`,
      );
  } else if (names.length === 1) name = names[0];
  else
    throw new ConfigError(
      names.length === 0
        ? `Brick: no service in ${rel(project, project.services)}/; add one with: brick add service <name>`
        : `Brick: more than one service (${list}); pick one with --service <name>.`,
    );
  const dir = join(project.services, name!);
  const file = definitionFile(dir, "service")!;
  return {
    name: name!,
    dir,
    file,
    source: readFileSync(file, "utf8"),
    id: exported(
      file,
      (source) => coreCall(source, "Service"),
      "Brick.Service(...)",
    ),
  };
}

function findResource(
  service: Located,
  wanted: string | undefined,
  required: boolean,
): Located | undefined {
  const root = join(service.dir, RESOURCES_FOLDER);
  const names = folders(root).filter((name) =>
    definitionFile(join(root, name), "resource"),
  );
  let name = wanted && kebabCase(camelCase(wanted));
  if (!name && required && names.length === 1) name = names[0];
  if (!name) {
    if (!required) return undefined;
    throw new ConfigError(
      `Brick: a command belongs to a resource; pick one with --resource <name>${names.length ? ` (${names.join(", ")})` : `; add one with: brick add resource <name> --service ${service.name}`}.`,
    );
  }
  if (!names.includes(name))
    throw new ConfigError(
      `Brick: no resource "${wanted}" in service ${service.name}${names.length ? `; the resources are ${names.join(", ")}` : ""}.`,
    );
  const dir = join(root, name);
  const file = definitionFile(dir, "resource")!;
  return {
    name,
    dir,
    file,
    id: exported(file, () => "[\\w$]+\\.resource", "<service>.resource(...)"),
  };
}

/** What the test of a record action may rely on in the resource's table. */
interface ReadTable {
  /** The name the table is exported under, which the service's database lists. */
  name: string;
  /** The kind of its `id` column, when it is one of the plain spellings; a test may ask for a row only then. */
  id?: "string" | "number";
}

const ID_COLUMNS: Record<string, "string" | "number"> = {
  text: "string",
  varchar: "string",
  char: "string",
  integer: "number",
  int: "number",
  smallint: "number",
  serial: "number",
  bigserial: "number",
  real: "number",
};

/**
 * The table of a resource, read with certainty or not at all: the resource's
 * one `table: <name>`, the relative file it is imported from, its export there
 * and its one `id` column in the form `id: integer(...)`. Anything else (a
 * callback table, a table from a package, an alias that is re-exported)
 * is `undefined`, and the test is a todo.
 */
function readTable(resource: Located): ReadTable | undefined {
  const source = readFileSync(resource.file, "utf8");
  const used = new Set(
    [...code(source).matchAll(/\btable\s*:\s*([\w$]+)\s*(?:,|\}|$)/gm)].map(
      (match) => match[1]!,
    ),
  );
  if (used.size !== 1) return undefined;
  const imported = importOf(source, [...used][0]!);
  if (!imported?.from.startsWith(".")) return undefined;
  const file = join(dirname(resource.file), `${imported.from}.ts`);
  if (!existsSync(file)) return undefined;
  const table = code(readFileSync(file, "utf8"));
  const name = imported.name.replace(/[\\$]/g, "\\$&");
  if (!new RegExp(`\\bexport\\s+const\\s+${name}\\s*=`).test(table))
    return undefined;
  const ids = [...table.matchAll(/\bid\s*:\s*([\w$]+)\s*\(/g)];
  const columns = table.match(/\bid\s*:/g) ?? [];
  const id = columns.length === 1 ? ID_COLUMNS[ids[0]?.[1] ?? ""] : undefined;
  return { name: imported.name, id };
}

const definitionSources = (dir: string) =>
  existsSync(dir)
    ? [
        ...new Bun.Glob(`**/*.{${DEFINITION_EXTENSIONS.join(",")}}`).scanSync({
          cwd: dir,
          absolute: true,
        }),
      ]
    : [];

/** The database a service defines in its own folder: the dialect it is written for, and each `Brick.Database(...)` call's arguments. */
function databaseOf(service: Located): {
  dialect?: Dialect;
  calls: string[];
} {
  const calls = definitionSources(service.dir)
    .filter((file) => !TEST_FILE.test(file))
    .flatMap((file) => {
      const source = readFileSync(file, "utf8");
      return coreNames(source, "Database").flatMap((name) =>
        callArguments(source, name),
      );
    });
  const dialects = new Set<Dialect>();
  for (const call of calls) {
    if (/\bpostgres\s*:/.test(call)) dialects.add("postgres");
    if (/\bsqlite\s*:/.test(call)) dialects.add("sqlite");
  }
  return { calls, ...(dialects.size === 1 && { dialect: [...dialects][0] }) };
}

/** The code of `files`, with comments and strings blanked. */
const codeOf = (files: Iterable<string>) =>
  [...files]
    .filter((file) => existsSync(file))
    .map((file) => code(readFileSync(file, "utf8")))
    .join("\n");

/** The entry and every file under the services folder. */
const ownFiles = (project: LoadedConfig) => [
  project.entry,
  ...definitionSources(project.services),
];

/**
 * An import that cannot be a package: a relative path, a `#` import, or a `@/` or `~` path of the tsconfig.
 * shortcut: another tsconfig alias is not followed, because Bun downloads a package that it cannot find; upgrade if an app needs one.
 */
const LOCAL_IMPORT = /^(?:[.#~]|@\/)/;

/**
 * The project's files that the app loads: the entry, the definition files, and
 * what they import, directly or not. Not a package's files or generated ones.
 */
function importedFiles(project: LoadedConfig): Set<string> {
  const files = new Set([
    project.entry,
    ...scanDefinitionFiles(project.services).map((file) =>
      join(project.services, file),
    ),
  ]);
  // A Set's loop also visits what is added on the way.
  for (const file of files) {
    let imports: Bun.Import[];
    try {
      const loader = file.endsWith("x") ? "tsx" : "ts";
      imports = new Bun.Transpiler({ loader }).scanImports(
        readFileSync(file, "utf8"),
      );
    } catch {
      continue; // Not there, or it does not parse.
    }
    for (const { path } of imports) {
      if (!LOCAL_IMPORT.test(path)) continue;
      let target: string;
      try {
        target = Bun.resolveSync(path, dirname(file));
      } catch {
        continue;
      }
      if (
        DEFINITION_EXTENSIONS.includes(extname(target).slice(1)) &&
        !target.split(sep).includes("node_modules") &&
        !target.startsWith(`${resolve(project.generated)}${sep}`)
      )
        files.add(target);
    }
  }
  return files;
}

const rel = (project: LoadedConfig, path: string) =>
  posix(relative(project.root, path));

/** Everything `brick add <kind> <name>` would write and change, without touching a file. */
export function planAdd(
  project: LoadedConfig,
  kind: AddKind,
  rawName: string,
  options: AddOptions = {},
): AddPlan {
  const camel = camelCase(rawName);
  if (!/^[a-z][a-zA-Z0-9]*$/.test(camel))
    throw new ConfigError(
      `Brick: "${rawName}" is not a name; start with a letter and use letters, digits, - or _.`,
    );
  if (RESERVED.has(camel))
    throw new ConfigError(
      `Brick: "${rawName}" is a reserved word, so it cannot name a constant; pick another name.`,
    );
  if (options.on !== undefined && !EVENT_NAME.test(options.on))
    throw new ConfigError(
      `Brick: --on "${options.on}" is not an event name; use <service>.<event>, such as orders.shipped, <resource>.create, .update or .delete for a CRUD, or orders.* for all of a service's.`,
    );
  const stem = kebabCase(camel);
  // A service, resource, listener, schedule and workflow are named in kebab case; the rest in camel case.
  const kebabNamed = [
    "service",
    "resource",
    "listener",
    "schedule",
    "workflow",
  ];
  const names = (): Names => ({
    name: kebabNamed.includes(kind) ? stem : camel,
    id: kind === "workflow" ? camel[0]!.toUpperCase() + camel.slice(1) : camel,
  });

  const misplaced = (flag: keyof AddOptions, kinds: AddKind[]) => {
    if (options[flag] !== undefined && !kinds.includes(kind))
      throw new ConfigError(
        `Brick: --${flag} applies to ${kinds.join(" and ")} only, not ${kind}.`,
      );
  };
  misplaced("resource", ["action", "command"]);
  misplaced("on", ["listener"]);
  misplaced("db", ["service"]);
  if (kind === "service" && options.service !== undefined)
    throw new ConfigError(
      "Brick: a service is the owner; --service does not apply to it.",
    );
  if (options.db !== undefined && options.db !== "sqlite")
    throw new ConfigError(
      `Brick: --db ${options.db} is not scaffolded; use --db sqlite, or edit the service for another database.`,
    );

  const plan: AddPlan = { writes: [], edits: [], notes: [] };
  const entry = rel(project, project.entry);
  const text = codeOf(ownFiles(project));
  /** Whether the app calls `name`, in its own files or in what it imports. */
  const calls = (name: string) => {
    const call = new RegExp(`${name}\\(`);
    return call.test(text) || call.test(codeOf(importedFiles(project)));
  };
  const write = (path: string, source: string) => {
    if (existsSync(path))
      throw new ConfigError(
        `Brick: ${rel(project, path)} already exists; \`brick add\` never overwrites a file.`,
      );
    if (!parses(source))
      throw new ConfigError(
        `Brick: the ${rel(project, path)} that \`brick add\` would write does not parse; pick another name.`,
      );
    plan.writes.push({ path, source });
  };
  /** Refuse a name that a constant would shadow in the files this writes. */
  const unshadowed = (ids: string[], taken: string[]) => {
    for (const id of ids)
      if ([...IMPORTED, ...taken].includes(id))
        throw new ConfigError(
          `Brick: "${id}" is already a name in the file \`brick add\` would write (an import or a declaration), and a new constant of that name would shadow it; pick another name.`,
        );
  };
  const edit = (
    path: string,
    hint: string,
    update: (source: string) => string | undefined,
  ) => {
    const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    const after = before === undefined ? undefined : update(before);
    plan.edits.push({
      path,
      before: before ?? "",
      // An edit that does not parse is not made; its hint is printed.
      after: after !== undefined && !parses(after) ? undefined : after,
      hint,
    });
  };
  /** Import `line` in `source`, or refuse when the file binds its name to another thing. */
  const imported = (path: string, source: string, line: string, id: string) => {
    const next = addImport(source, line);
    if (next === undefined)
      throw new ConfigError(
        `Brick: "${id}" is already declared or imported in ${rel(project, path)}, for something else; pick another name, or rename that one.`,
      );
    return next;
  };
  if (kind === "service") {
    const dir = join(project.services, stem);
    const file = join(dir, `${stem}.service.ts`);
    const service = names();
    unshadowed([service.id], options.db === "sqlite" ? ["database"] : []);
    write(
      file,
      templates.service(service, { sqlite: options.db === "sqlite" }),
    );
    const line = `import { ${service.id} } from "${specifier(project.entry, file)}";`;
    edit(
      project.entry,
      `In ${entry}, add ${line} and put ${service.id} in the services of Brick.App({ ... }).`,
      (source) =>
        addToCall(
          imported(project.entry, source, line, service.id),
          coreNames(source, "App")[0] ?? "Brick.App",
          ["services"],
          service.id,
          "array",
        ),
    );
    return plan;
  }

  const service = findService(project, options.service);
  const def = names();
  const place = (...segments: string[]) => join(service.dir, ...segments);
  const toService = (file: string): Owner => ({
    id: service.id,
    from: specifier(file, service.file),
  });
  // `middleware: [...]` and the shorthand `{ middleware }`, in code: a comment saying "no middleware" is not one.
  const middleware = /\bmiddleware\b/.test(code(service.source!));
  const database = databaseOf(service);
  const storage = /\bStorage\(|storage\s*:/.test(text);
  /** The storage a note suggests: `memory()`, unless the host refuses it. */
  const host = hostOf(project.config.host);
  // @brickkit/alchemy gives an app without a storage one.
  const given = host.name === "cloudflare";
  const driver = check([{ kind: "memory" }], host).length
    ? "Brick.redis()"
    : "Brick.memory()";
  /** A public handler gets a rate limit when a storage can count; otherwise a note says to add both. */
  const limited = (what: string, target: string) => {
    if (middleware) return false;
    if (storage) return true;
    plan.notes.push(
      `${what} is public: add ${given ? "" : `storage: Brick.Storage({ driver: ${driver} }) to Brick.App({ ... }), and `}rateLimit: [{ per: "ip", max: 60, windowMs: 60_000 }] to ${target}.`,
    );
    return false;
  };

  if (kind === "resource") {
    const dir = place(RESOURCES_FOLDER, stem);
    const file = join(dir, `${stem}.resource.ts`);
    const tableFile = join(dir, `${stem}.table.ts`);
    const table: Owner = { id: `${def.id}Table`, from: `./${stem}.table` };
    const dialect: Dialect = database.dialect ?? "sqlite";
    unshadowed([def.id, table.id], [service.id]);
    if (!database.dialect)
      plan.notes.push(
        `${def.id}Table is written for SQLite, because the database of ${service.name} is not defined in its folder; use pgTable for Postgres.`,
      );
    write(file, templates.resource(def, toService(file), table));
    write(tableFile, templates.table(def, dialect));
    const line = `import { ${table.id} } from "${specifier(service.file, tableFile)}";`;
    edit(
      service.file,
      `In ${rel(project, service.file)}, add ${line} and ${def.id}: ${table.id} to the tables of the service's Brick.Database(name, { ... }); a service with no database needs one first.`,
      (source) =>
        addToCall(
          imported(service.file, source, line, table.id),
          coreNames(source, "Database")[0] ?? "Brick.Database",
          ["tables"],
          `${def.id}: ${table.id}`,
          "object",
        ),
    );
    return plan;
  }

  /** Refuse a name that a definition of another kind in `dirs` has: they share one name in the service or the resource. */
  const unshared = (dirs: [string, DefinitionKind][], what: string) => {
    for (const [dir, other] of dirs) {
      const taken = existsSync(dir)
        ? readdirSync(dir).find((name) => {
            const match = DEFINITION_FILE.exec(name);
            return match?.[2] === other && match[1] === stem;
          })
        : undefined;
      if (taken)
        throw new ConfigError(
          `Brick: "${camel}" is already a ${other} (${rel(project, join(dir, taken))}): a ${other} and a ${kind} share one name in ${what}; pick another name.`,
        );
    }
  };
  const inService = (...kinds: DefinitionKind[]): [string, DefinitionKind][] =>
    kinds.map((other) => [place(SERVICE_FOLDERS[other]!), other]);

  if (kind === "action" || kind === "command") {
    const resource = findResource(
      service,
      options.resource,
      kind === "command",
    );
    const dir = resource
      ? join(resource.dir, RESOURCE_FOLDERS[kind])
      : place(SERVICE_FOLDERS.action!);
    const file = join(dir, `${stem}.${kind}.ts`);
    const test = join(dir, `${stem}.test.ts`);
    unshadowed([def.id], [service.id, ...(resource ? [resource.id] : [])]);
    if (resource) {
      const other = kind === "action" ? "command" : "action";
      unshared(
        [[join(resource.dir, RESOURCE_FOLDERS[other]), other]],
        `resource ${resource.name}`,
      );
    } else unshared(inService("tool", "webhook"), `service ${service.name}`);
    const attach = (target: Located): Owner => ({
      id: target.id,
      from: specifier(file, target.file),
    });
    const serviceFrom = toService(test);
    if (kind === "command") {
      write(file, templates.command(def, attach(resource!)));
      write(test, templates.commandTest(def, stem));
    } else if (resource) {
      const rateLimited = limited(camel, def.id);
      write(file, templates.recordAction(def, attach(resource), rateLimited));
      // A live test needs the actor (middleware), a SQLite database that holds the table, and an id of a known kind.
      const table = readTable(resource);
      const holds = (name: string) =>
        database.calls.some((call) =>
          new RegExp(`\\b${name.replace(/[\\$]/g, "\\$&")}\\b`).test(call),
        );
      const todo = (setup: string, because: string) => ({
        todo: `${setup}, call run with the id of a row that does not exist, and assert it fails with NotFound`,
        because,
      });
      const pending = middleware
        ? todo(
            "provide the service's actor",
            `${service.name} has middleware: its caller needs an actor`,
          )
        : database.dialect === "postgres"
          ? todo(
              "give the test a Postgres database with the schema",
              "it needs a Postgres database",
            )
          : database.dialect !== "sqlite" || !table || !holds(table.name)
            ? todo(
                `give the test a database with the table of ${resource.name}`,
                `the table of ${resource.name} is not in the tables of a SQLite database of ${service.name} that brick add can read: add it`,
              )
            : !table.id
              ? todo(
                  "give the test a row id of the right kind",
                  `the id column of the table of ${resource.name} is not in a form brick add reads`,
                )
              : undefined;
      write(
        test,
        pending
          ? pendingTest(def, stem, kind, pending.todo)
          : templates.recordActionTest(
              def,
              serviceFrom,
              stem,
              rateLimited,
              table?.id === "number" ? "0" : `"missing"`,
            ),
      );
      if (pending)
        plan.notes.push(
          `The test for ${camel} is a todo, because ${pending.because}.`,
        );
    } else {
      const rateLimited = limited(camel, def.id);
      write(
        file,
        templates.action(def, attach(service), {
          open: !middleware,
          limited: rateLimited,
        }),
      );
      write(
        test,
        middleware
          ? pendingTest(
              def,
              stem,
              kind,
              "provide the service's actor, call run({}), and assert it answers { ok: true }",
            )
          : actionTest(def, serviceFrom, stem, rateLimited),
      );
      if (middleware)
        plan.notes.push(
          `${service.name} has middleware, so the test for ${camel} is a todo: provide the service's actor, then call ${camel}.run().`,
        );
    }
    return plan;
  }

  const dir = place(SERVICE_FOLDERS[kind]!);
  const file = join(dir, `${stem}.${kind}.ts`);
  const here = toService(file);
  unshadowed([def.id], [service.id]);
  switch (kind) {
    case "listener": {
      write(
        file,
        templates.listener(def, here, options.on ?? `${service.name}.changed`),
      );
      if (!calls("outboxTable"))
        plan.notes.push(
          `Events need an outbox: add outbox: Brick.outboxTable("sqlite") to the tables of a database, and run the migration.`,
        );
      break;
    }
    case "schedule": {
      if (!dependsOn(project.root, "@brickkit/schedules"))
        throw new ConfigError(
          "Brick: schedules are in a package of their own, and the package.json of this app does not list it. Install it with `bun add @brickkit/schedules`, then run `brick add` again.",
        );
      // Brick.App({ ... }) throws on a schedule when no database holds the table, so the app would not load.
      if (!calls("scheduleTable"))
        throw new ConfigError(
          `Brick: a schedule keeps its state in a scheduleTable(), and no database in this app has one. Add schedules: scheduleTable("sqlite") of @brickkit/schedules to the tables of a database (scheduleTable("postgres") for Postgres), run the migration, then run \`brick add\` again.`,
        );
      unshadowed([def.id], ["schedule"]);
      if (["schedule", "Effect"].includes(service.id))
        throw new ConfigError(
          `Brick: the service constant "${service.id}" has the name of an import that a schedule needs. Rename the constant, then run \`brick add\` again.`,
        );
      write(file, templates.schedule(def, here));
      break;
    }
    case "workflow": {
      if (!dependsOn(project.root, "@brickkit/workflows"))
        throw new ConfigError(
          "Brick: workflows are in a package of their own, and the package.json of this app does not list it. Install it with `bun add @brickkit/workflows`, then run `brick add` again.",
        );
      unshadowed([def.id], ["Activity", "Workflow"]);
      write(file, templates.workflow(def));
      plan.notes.push(
        `Register it with the workflow engine: add ${def.id}Live to Brick.App({ layer }) as Layer.provide(${def.id}Live, engine), where engine = workflowEngine(<database>) of @brickkit/workflows. Start a run with ${def.id}.execute(payload).`,
      );
      break;
    }
    case "socket":
      if (!dependsOn(project.root, "@brickkit/sockets"))
        throw new ConfigError(
          "Brick: sockets are in a package of their own, and the package.json of this app does not list it. Install it with `bun add @brickkit/sockets`, then run `brick add` again.",
        );
      unshadowed([def.id], ["socket"]);
      if (["socket", "Effect", "Schema"].includes(service.id))
        throw new ConfigError(
          `Brick: the service constant "${service.id}" has the name of an import that a socket needs. Rename the constant, then run \`brick add\` again.`,
        );
      write(file, templates.socket(def, here));
      break;
    case "tool":
      unshared(inService("action", "webhook"), `service ${service.name}`);
      // An agent may call any tool, so one in a service with no middleware refuses every call until its guard checks the caller.
      write(file, templates.tool(def, here, !middleware));
      if (!middleware)
        plan.notes.push(
          `${camel} refuses every call until you replace its guard with a check of the caller: its service has no middleware, and the MCP endpoint does no authentication.`,
        );
      if (!calls("createMcpHandler"))
        plan.notes.push(
          `Nothing serves tools yet: mount an MCP endpoint with Brick.createMcpRegistry and Brick.createMcpHandler (see /docs/tools-and-mcp).`,
        );
      break;
    case "webhook": {
      if (!dependsOn(project.root, "@brickkit/webhooks"))
        throw new ConfigError(
          "Brick: webhooks are in a package of their own, and the package.json of this app does not list it. Install it with `bun add @brickkit/webhooks`, then run `brick add` again.",
        );
      unshared(inService("action", "tool"), `service ${service.name}`);
      unshadowed([def.id], ["webhook", "standardWebhooks"]);
      if (
        ["webhook", "standardWebhooks", "Config", "Effect", "Schema"].includes(
          service.id,
        )
      )
        throw new ConfigError(
          `Brick: the service constant "${service.id}" has the name of an import that a webhook needs. Rename the constant, then run \`brick add\` again.`,
        );
      const secret = `${stem.replace(/-/g, "_").toUpperCase()}_WEBHOOK_SECRET`;
      write(file, templates.webhook(def, here, secret));
      plan.notes.push(
        `Set ${secret} in the environment, which brick start checks.`,
      );
      if (!storage && !given)
        plan.notes.push(
          `Webhooks drop repeated deliveries in a storage: add storage: Brick.Storage({ driver: ${driver} }) to Brick.App({ ... }).`,
        );
      break;
    }
  }
  if (
    kind === "schedule" ||
    kind === "workflow" ||
    kind === "listener" ||
    kind === "socket"
  ) {
    const need = { name: def.name, service: service.name };
    const needs: Need[] = [
      // On Cloudflare it counts that the workflow is registered in the app's layer.
      { kind: kind === "workflow" && given ? "engine" : kind, ...need },
    ];
    // shortcut: a text search for the option; the app is not loaded here.
    if (kind === "socket" && !/\bbroker\b/.test(codeOf(importedFiles(project))))
      needs.push({ kind: "broker", ...need });
    for (const { text: note } of check(needs, hostOf(project.config.host)))
      plan.notes.push(note);
  }
  return plan;
}

/** The lines that `after` has and `before` has not, for a dry run. */
function added(before: string, after: string): string[] {
  const had = new Set(before.split("\n"));
  return after.split("\n").filter((line) => !had.has(line));
}

/**
 * Write the files of `plan` and wire what it can; with `dryRun`, print what it
 * would do instead. Nothing is written when any new file already exists.
 */
export async function applyAdd(
  project: LoadedConfig,
  plan: AddPlan,
  dryRun: boolean,
): Promise<void> {
  const verb = dryRun ? "would " : "";
  for (const { path, source } of plan.writes) {
    console.log(`${verb}create ${rel(project, path)}`);
    if (dryRun) console.log(source.replace(/^/gm, "  "));
    else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, source, { flag: "wx" });
    }
  }
  for (const edit of plan.edits) {
    if (edit.after === undefined) {
      console.log(`add this yourself: ${edit.hint}`);
      continue;
    }
    // Already wired, as after an undo that kept the entry: nothing to change.
    if (edit.after === edit.before) continue;
    console.log(`${verb}update ${rel(project, edit.path)}`);
    if (dryRun)
      for (const line of added(edit.before, edit.after))
        console.log(`  + ${line}`);
    else writeFileSync(edit.path, edit.after);
  }
  for (const note of plan.notes) console.log(`note: ${note}`);
  // The manifest is what imports each new file, so the app registers it.
  if (!dryRun && project.file) await writeServiceManifest(project);
}
