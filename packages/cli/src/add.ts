import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { kebabCase } from "@brickkit/core/client";
import { ConfigError, type LoadedConfig } from "./config";
import {
  DEFINITION_EXTENSIONS,
  DEFINITION_FILE,
  RESOURCE_FOLDERS,
  RESOURCES_FOLDER,
  SERVICE_FOLDERS,
  type DefinitionKind,
} from "./definitions";
import { writeServiceManifest } from "./manifest";
import {
  actionTest,
  pendingTest,
  templates,
  type Dialect,
  type Names,
  type Owner,
} from "./add-templates";
import { addImport, addToCall } from "./source-edit";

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

/** `get-summary` and `GetSummary` become `getSummary`. */
function camelCase(name: string): string {
  const words = name.split(/[\s_-]+/).filter(Boolean);
  return words
    .map((word, index) =>
      index === 0
        ? word[0]!.toLowerCase() + word.slice(1)
        : word[0]!.toUpperCase() + word.slice(1),
    )
    .join("");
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

/** The exported constant that `pattern` finds in a definition file. */
function exported(file: string, pattern: RegExp, what: string): string {
  const id = pattern.exec(readFileSync(file, "utf8"))?.[1];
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
        `Brick: no service "${wanted}" in ${posix(relative(project.root, project.services))}/${list ? `; the services are ${list}` : "; add one with: brick add service <name>"}.`,
      );
  } else if (names.length === 1) name = names[0];
  else
    throw new ConfigError(
      names.length === 0
        ? `Brick: no service in ${posix(relative(project.root, project.services))}/; add one with: brick add service <name>`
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
      /export\s+const\s+([\w$]+)\s*=\s*defineService\(/,
      "defineService(...)",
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
    id: exported(
      file,
      /export\s+const\s+([\w$]+)\s*=\s*(?:[\w$]+\.resource|defineResource)\(/,
      "<service>.resource(...)",
    ),
  };
}

/** The text of the entry and every file under the services folder: where a definition's prerequisites may sit. */
function projectText(project: LoadedConfig): string {
  const files = existsSync(project.services)
    ? [
        ...new Bun.Glob(`**/*.{${DEFINITION_EXTENSIONS.join(",")}}`).scanSync({
          cwd: project.services,
          absolute: true,
        }),
      ]
    : [];
  return [project.entry, ...files]
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}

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
  const entry = posix(relative(project.root, project.entry));
  const text = projectText(project);
  const write = (path: string, source: string) => {
    if (existsSync(path))
      throw new ConfigError(
        `Brick: ${posix(relative(project.root, path))} already exists; \`brick add\` never overwrites a file.`,
      );
    plan.writes.push({ path, source });
  };
  const edit = (
    path: string,
    hint: string,
    update: (source: string) => string | undefined,
  ) => {
    const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    plan.edits.push({
      path,
      before: before ?? "",
      after: before === undefined ? undefined : update(before),
      hint,
    });
  };
  /** Add `id` to the array at `path` in `brick({ ... })`, with its import. */
  const registerInApp = (
    id: string,
    from: string,
    path: string[],
    label: string,
  ) => {
    const line = `import { ${id} } from "${specifier(project.entry, from)}";`;
    edit(
      project.entry,
      `In ${entry}, add ${line} and put ${id} in ${label}.`,
      (source) => {
        const next = addToCall(source, "brick", path, id, "array");
        return next && addImport(next, line);
      },
    );
  };

  if (kind === "service") {
    const dir = join(project.services, stem);
    const file = join(dir, `${stem}.service.ts`);
    const service = names();
    write(
      file,
      templates.service(service, { sqlite: options.db === "sqlite" }),
    );
    registerInApp(
      service.id,
      file,
      ["services"],
      "the services of brick({ ... })",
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
  const middleware = /\bmiddleware\s*:/.test(service.source!);

  if (kind === "resource") {
    const dir = place(RESOURCES_FOLDER, stem);
    const file = join(dir, `${stem}.resource.ts`);
    const tableFile = join(dir, `${stem}.table.ts`);
    const table: Owner = { id: `${def.id}Table`, from: `./${stem}.table` };
    const dialect: Dialect = /\bpostgres\s*:/.test(service.source!)
      ? "postgres"
      : "sqlite";
    write(file, templates.resource(def, toService(file), table));
    write(tableFile, templates.table(def, dialect));
    const line = `import { ${table.id} } from "${specifier(service.file, tableFile)}";`;
    edit(
      service.file,
      `In ${posix(relative(project.root, service.file))}, add ${line} and ${def.id}: ${table.id} to the tables of the service's defineDatabase({ ... }); a service with no database needs one first.`,
      (source) => {
        const next = addToCall(
          source,
          "defineDatabase",
          ["tables"],
          `${def.id}: ${table.id}`,
          "object",
        );
        return next && addImport(next, line);
      },
    );
    return plan;
  }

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
    const attach = (target: Located): Owner => ({
      id: target.id,
      from: specifier(file, target.file),
    });
    const serviceFrom = toService(test);
    if (kind === "command") {
      write(file, templates.command(def, attach(resource!)));
      write(test, templates.commandTest(def, stem));
    } else if (resource) {
      write(file, templates.recordAction(def, attach(resource)));
      write(
        test,
        middleware
          ? pendingTest(def, stem, kind)
          : templates.recordActionTest(def, serviceFrom, stem),
      );
    } else {
      write(file, templates.action(def, attach(service)));
      write(
        test,
        middleware
          ? pendingTest(def, stem, kind)
          : actionTest(def, serviceFrom, stem),
      );
    }
    if (middleware && kind === "action")
      plan.notes.push(
        `${service.name} has middleware, so the test for ${camel} is a todo: provide the service's actor, then call ${camel}.run().`,
      );
    return plan;
  }

  const dir = place(SERVICE_FOLDERS[kind]!);
  const file = join(dir, `${stem}.${kind}.ts`);
  const here = toService(file);
  switch (kind) {
    case "listener": {
      write(
        file,
        templates.listener(def, options.on ?? `${service.name}.changed`),
      );
      registerInApp(
        def.id,
        file,
        ["events", "listeners"],
        "events.listeners of brick({ ... })",
      );
      if (!/outboxTable\(/.test(text))
        plan.notes.push(
          `Events need an outbox: add outbox: outboxTable("sqlite") to the tables of a database, and run the migration.`,
        );
      break;
    }
    case "schedule": {
      write(file, templates.schedule(def));
      registerInApp(
        def.id,
        file,
        ["events", "schedules"],
        "events.schedules of brick({ ... })",
      );
      if (!/scheduleTable\(/.test(text))
        plan.notes.push(
          `Schedules need a table: add schedules: scheduleTable("sqlite") to the tables of a database, and run the migration.`,
        );
      break;
    }
    case "workflow": {
      write(file, templates.workflow(def));
      plan.notes.push(
        `Register it with the workflow engine: add ${def.id}Live to brick({ layer }) as Layer.provide(${def.id}Live, engine), where engine = workflowEngine(<database>). Start a run with ${def.id}.execute(payload).`,
      );
      break;
    }
    case "socket":
      write(file, templates.socket(def, here));
      break;
    case "tool":
      write(file, templates.tool(def, here));
      if (!/createMcpHandler\(/.test(text))
        plan.notes.push(
          `Nothing serves tools yet: mount an MCP endpoint with createMcpRegistry and createMcpHandler (see /docs/tools-and-mcp).`,
        );
      break;
    case "webhook": {
      const secret = `${kebabCase(camel).replace(/-/g, "_").toUpperCase()}_WEBHOOK_SECRET`;
      write(file, templates.webhook(def, here, secret));
      plan.notes.push(
        `Set ${secret} in the environment, which brick start checks.`,
      );
      if (!/defineStorage\(|storage\s*:/.test(text))
        plan.notes.push(
          `Webhooks drop repeated deliveries in a storage: add storage: defineStorage({ driver: memory() }) to brick({ ... }).`,
        );
      break;
    }
  }
  return plan;
}

const rel = (project: LoadedConfig, path: string) =>
  posix(relative(project.root, path));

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
