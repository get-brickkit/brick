import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { kebabCase } from "@brickkit/core/client";
import { PROJECT_DEFAULTS } from "../config";
import { DEFINITION_FILE, isTest, type DefinitionKind } from "../definitions";
import { callNames } from "../source-edit";

// ESTree nodes as ESLint and oxlint hand them to rules. Kept loose on purpose:
// the rules read a handful of fields and run under both linters.
export type Node = any;

export interface RuleContext {
  filename: string;
  cwd?: string;
  settings?: { brick?: Partial<BrickSettings> };
  sourceCode: { getText(node?: Node): string; scopeManager?: Node };
  report(descriptor: {
    node: Node;
    message: string;
    fix?: (fixer: Fixer) => unknown;
  }): void;
}

export interface Fixer {
  insertTextBefore(node: Node, text: string): unknown;
}

export interface Rule {
  meta: {
    type: "problem" | "suggestion" | "layout";
    docs: { description: string };
    fixable?: "code";
    schema: unknown[];
  };
  create(
    context: RuleContext,
  ): Record<string, ((node: Node) => void) | undefined>;
}

export function defineRule(
  type: Rule["meta"]["type"],
  description: string,
  create: Rule["create"],
  options: { fixable?: "code" } = {},
): Rule {
  return {
    meta: {
      type,
      docs: { description },
      fixable: options.fixable,
      schema: [],
    },
    create,
  };
}

/** Paths from brick.config.ts, relative to `root`. Linters pass them in `settings.brick`. */
export interface BrickSettings {
  root: string;
  services: string;
  generated: string;
  /** The variables Brick checks at startup, for `declared-config`, which `brick lint` runs on the bundled app. */
  listedConfig?: string[];
  /** `lint.verbs`, for `naming`. */
  verbs?: string[];
}

/** Browser code folder, which may import only the client and the contract. */
export const WEB_DIR = "web";

const posix = (path: string) => path.split(sep).join("/");

/** The settings with Brick's default paths, each relative to the root without a trailing slash. */
export function brickSettings(context: RuleContext): BrickSettings {
  const given = context.settings?.brick ?? {};
  const root = given.root ?? context.cwd ?? process.cwd();
  const from = (path: string) => posix(relative(root, resolve(root, path)));
  return {
    root,
    services: from(given.services ?? PROJECT_DEFAULTS.services),
    generated: from(given.generated ?? PROJECT_DEFAULTS.generated),
    verbs: given.verbs,
  };
}

/** The folders a service may live in: its kebab-case name, or the name itself. */
export const serviceFolders = (name: string) => [kebabCase(name), name];

export interface FileInfo {
  settings: BrickSettings;
  rel: string;
  base: string;
  inServices: boolean;
  /** Service folder name, for files under `<services>/<name>/`. */
  service?: string;
  /** Path segments after the service folder (the last one is the file). */
  rest: string[];
  /** Definition kind from the file suffix, and the name before it. */
  kind?: DefinitionKind;
  stem?: string;
  /** Tests, dependencies and generated files: no rule checks them. */
  ignored: boolean;
  /** Tests, local plugins and generated files are not app definitions. */
  exempt: boolean;
}

/**
 * Whether a folder with the name of a test folder, such as `services/tests/`, is a service's own:
 * a `*.service.ts` straight in it defines the service the folder is named for. A folder of
 * test helpers has none, even when a helper there defines a service of another name.
 */
function isServiceFolder(services: string, folder: string): boolean {
  const dir = join(services, folder);
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((file) => {
    if (DEFINITION_FILE.exec(file)?.[2] !== "service") return false;
    let source: string;
    try {
      source = readFileSync(join(dir, file), "utf8");
    } catch {
      return false; // Such as `.#tests.service.ts`, the link to nothing that Emacs makes for an unsaved file.
    }
    return callNames(source, "Service").some((name) =>
      serviceFolders(name).includes(folder),
    );
  });
}

export function fileInfo(context: RuleContext): FileInfo {
  const settings = brickSettings(context);
  const rel = posix(relative(settings.root, context.filename));
  const { services: servicesDir, generated } = settings;
  const base = basename(rel);
  const inServices = rel.startsWith(`${servicesDir}/`);
  const parts = inServices ? rel.slice(servicesDir.length + 1).split("/") : [];
  const match = DEFINITION_FILE.exec(base);
  const segments = rel.split("/");
  const [folder, ...rest] = parts;
  // Only a folder that would be skipped is read from the disk.
  const tested =
    rest.length > 0 &&
    isTest(`${folder}/`) &&
    isServiceFolder(resolve(settings.root, servicesDir), folder!)
      ? `${servicesDir}/${rest.join("/")}`
      : rel;
  const ignored =
    isTest(tested) ||
    segments.includes("node_modules") ||
    rel.startsWith(`${generated}/`);
  return {
    settings,
    rel,
    base,
    inServices,
    service: rest.length > 0 ? folder : undefined,
    rest,
    kind: match?.[2] as DefinitionKind | undefined,
    stem: match?.[1],
    ignored,
    exempt: ignored || segments.includes("plugins"),
  };
}

/** A string literal's value, or a template literal's text when it has no expressions. */
export function stringValue(node: Node): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string")
    return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

export function propertyName(property: Node): string | undefined {
  if (property?.type !== "Property" || property.computed) return undefined;
  const key = property.key;
  if (key.type === "Identifier") return key.name;
  return typeof key.value === "string" ? key.value : undefined;
}

export function getProperty(object: Node, name: string): Node | undefined {
  if (object?.type !== "ObjectExpression") return undefined;
  return object.properties.find(
    (property: Node) => propertyName(property) === name,
  );
}

export function objectKeys(object: Node): string[] | undefined {
  if (object?.type !== "ObjectExpression") return undefined;
  const keys: string[] = [];
  for (const property of object.properties) {
    const name = propertyName(property);
    if (name === undefined) return undefined; // a spread or computed key: unknown keys
    keys.push(name);
  }
  return keys;
}

export interface SchemaChain {
  /** `Struct` for `Schema.Struct(...)`, `String` for `Schema.String`. */
  kind: string;
  /** The `Schema.X(...)` call, when it is one. */
  call?: Node;
  /** The arguments of every `.annotate(...)` after it. */
  annotations: Node[];
}

/** Read `Schema.Struct({ ... }).annotate({ ... })` and `Schema.String.annotate(...)`. */
export function schemaChain(node: Node): SchemaChain | undefined {
  const annotations: Node[] = [];
  let current = node;
  for (;;) {
    const callee =
      current?.type === "CallExpression" ? current.callee : current;
    if (callee?.type !== "MemberExpression" || callee.computed)
      return undefined;
    if (
      current.type === "CallExpression" &&
      callee.property.name === "annotate"
    ) {
      annotations.push(...current.arguments);
      current = callee.object;
      continue;
    }
    if (callee.object.type === "Identifier" && callee.object.name === "Schema")
      return {
        kind: callee.property.name,
        call: current.type === "CallExpression" ? current : undefined,
        annotations,
      };
    return undefined;
  }
}

/** Whether a node is a `Schema.Struct({ ... })`, with what is chained after it. */
export const isStruct = (node: Node) => schemaChain(node)?.kind === "Struct";

export interface Definition {
  kind: DefinitionKind | "plugin" | "crud";
  call: Node;
  /** The service or resource it attaches to (`orders` in `orders.action(...)`). */
  owner?: string;
  /** The identifier that `owner` is the name of. */
  ownerNode?: Node;
  config?: Node;
  name?: string;
  nameNode?: Node;
}

/** What each function of `@brickkit/core` that takes a definition defines, by the name it exports. */
const DEFINE_FUNCTIONS: Record<string, Definition["kind"]> = {
  Service: "service",
  Plugin: "plugin",
  crud: "crud",
};

const TABLE_FUNCTIONS = ["sqliteTable", "pgTable"];

/**
 * The name `@brickkit/core` exports a called function under: `Service` for
 * `Brick.Service(...)`, `Service(...)` and an alias of it. `undefined` for a
 * function of another module, such as Effect's `Context.Service`.
 */
export function coreName(
  callee: Node,
  from = "@brickkit/core",
): string | undefined {
  const member = callee?.type === "MemberExpression" && !callee.computed;
  const id = member ? callee.object : callee;
  if (id?.type !== "Identifier") return undefined;
  for (const statement of programOf(callee).body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.source.value !== from
    )
      continue;
    for (const { type, local, imported } of statement.specifiers) {
      if (local.name !== id.name) continue;
      if (type === "ImportNamespaceSpecifier")
        return member ? callee.property.name : undefined;
      return member ? undefined : (imported?.name ?? imported?.value);
    }
  }
  return undefined;
}

const ATTACH_METHODS: Record<string, Definition["kind"]> = {
  action: "action",
  tool: "tool",
  listener: "listener",
  resource: "resource",
  command: "command",
};

/** What a call defines, matching the call shapes in the project structure. */
export function definitionOf(call: Node): Definition | undefined {
  if (call?.type !== "CallExpression") return undefined;
  const [first, second] = call.arguments;
  const callee = call.callee;
  // `schedule(orders, { ... })`, `webhook(orders, { ... })` and `socket(orders, { ... })`: the service is the first argument, not the object of the call.
  if (coreName(callee, "@brickkit/schedules") === "schedule")
    return first?.type === "Identifier"
      ? attached(call, "schedule", first, second)
      : undefined;
  if (coreName(callee, "@brickkit/webhooks") === "webhook")
    return first?.type === "Identifier"
      ? attached(call, "webhook", first, second)
      : undefined;
  // A raw socket is no definition: no rule checks one.
  if (coreName(callee, "@brickkit/sockets") === "socket")
    return first?.type === "Identifier"
      ? attached(call, "socket", first, second)
      : undefined;
  const defined = coreName(callee);
  const kind = defined
    ? DEFINE_FUNCTIONS[defined]
    : callee.type === "Identifier" && TABLE_FUNCTIONS.includes(callee.name)
      ? "table"
      : undefined;
  if (kind) {
    if (kind === "service" || kind === "table") {
      const name = stringValue(first);
      if (name === undefined) return undefined;
      return { kind, call, name, nameNode: first, config: second };
    }
    if (first?.type !== "ObjectExpression") return undefined;
    const nameNode = getProperty(first, "name")?.value;
    return {
      kind,
      call,
      config: first,
      name: stringValue(nameNode),
      nameNode,
    };
  }
  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.object.type !== "Identifier"
  )
    return undefined;
  const attaches = ATTACH_METHODS[callee.property.name];
  if (!attaches) return undefined;
  const ownerNode = callee.object;
  if (attaches === "command") {
    const name = stringValue(first);
    if (name === undefined || second?.type !== "ObjectExpression")
      return undefined;
    return {
      kind: attaches,
      call,
      owner: ownerNode.name,
      ownerNode,
      name,
      nameNode: first,
      config: second,
    };
  }
  return attached(call, attaches, ownerNode, first);
}

function attached(
  call: Node,
  kind: Definition["kind"],
  ownerNode: Node,
  config: Node,
): Definition | undefined {
  if (config?.type !== "ObjectExpression") return undefined;
  const nameNode = getProperty(config, "name")?.value;
  const name = stringValue(nameNode);
  // A resource needs its name and table; anything else called `.resource` is not one.
  if (kind === "resource" && name === undefined) return undefined;
  // So does a listener or a schedule need its `run`: `queue.schedule({ ... })` of another library is neither.
  if (
    (kind === "listener" || kind === "schedule") &&
    !getProperty(config, "run")
  )
    return undefined;
  const owner = ownerNode.name;
  return { kind, call, owner, ownerNode, config, name, nameNode };
}

/** The nearest enclosing definition of one of `kinds`. */
export function enclosingDefinition(
  node: Node,
  kinds?: Definition["kind"][],
): Definition | undefined {
  for (let current = node.parent; current; current = current.parent) {
    const definition = definitionOf(current);
    if (definition && (!kinds || kinds.includes(definition.kind)))
      return definition;
  }
  return undefined;
}

export function isFunction(node: Node): boolean {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

export function enclosingFunction(node: Node): Node | undefined {
  for (let current = node.parent; current; current = current.parent)
    if (isFunction(current)) return current;
  return undefined;
}

export function programOf(node: Node): Node {
  let current = node;
  while (current.parent) current = current.parent;
  return current;
}

/** Local name to import source, for the file's import declarations. */
export function importSources(program: Node): Map<string, string> {
  const sources = new Map<string, string>();
  for (const statement of program.body)
    if (statement.type === "ImportDeclaration")
      for (const specifier of statement.specifiers)
        sources.set(specifier.local.name, statement.source.value);
  return sources;
}

/** An import source resolved to a project-relative path; undefined for packages. */
export function resolveImport(
  info: FileInfo,
  context: RuleContext,
  source: string,
): string | undefined {
  if (!source.startsWith(".")) return undefined;
  return posix(
    relative(info.settings.root, resolve(dirname(context.filename), source)),
  );
}

/** `name.method(...)` with a non-computed property, or a bare `fn(...)` (no `object`). */
export function memberCall(
  node: Node,
): { object?: string; property: string } | undefined {
  if (node?.type !== "CallExpression") return undefined;
  const callee = node.callee;
  if (callee.type === "Identifier") return { property: callee.name };
  if (callee.type !== "MemberExpression" || callee.computed) return undefined;
  return {
    object:
      callee.object.type === "Identifier" ? callee.object.name : undefined,
    property: callee.property.name,
  };
}
