// Moves an app of Brick 0.21 to the packages that took parts of @brickkit/core,
// in .ts and .tsx files and in the ts blocks of .md and .mdx files.
//
//   bun scripts/codemod-packages.ts <file or folder>...
//
// Give it the whole app at once: the service a schedule belongs to is often read
// from another file. A second run changes nothing. A call that may be meant and
// that it is not certain of stays as it is, and is printed as `file:line reason`.
// A `workflow: true` of a listener or a schedule becomes `run: durable(run)`.
// `service.webhook({...})` becomes `webhook(service, {...})`, as a schedule does,
// and so do `service.socket({...})` and `service.rawSocket({...})`.
// `Brick.Files` becomes `files`, and the `files` of a service goes into its `uses`.
// `telemetry: { otlp }` of `Brick.App` becomes `telemetry({ otlp })` in its `use`.
// It does not follow every way to reach a service, such as a member of an object:
// the type checker finds those, so run it after. It adds each package to the
// package.json that lists @brickkit/core. It does not format.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { ts } from "ts-morph";
import {
  type CodemodResult,
  compile,
  filesOf,
  type Left,
  type Source,
} from "./codemod-brick-names";

/** What left @brickkit/core, by the package that has it now. */
const MOVED: Record<
  string,
  {
    values: readonly string[];
    types: readonly string[];
    /**
     * The methods of a service that are now functions of the package, which take
     * the service first. Each says whether a config with these keys looks like
     * its own, for a receiver that is not certainly a service.
     */
    methods: Record<string, (keys: string[]) => boolean>;
  }
> = {
  "@brickkit/schedules": {
    values: ["scheduleTable"],
    types: [
      "Schedule",
      "ScheduleConfig",
      "ScheduleRun",
      "WorkflowScheduleRun",
      "ScheduleTable",
      "CronExpression",
    ],
    methods: {
      schedule: (keys) =>
        keys.includes("run") &&
        (keys.includes("cron") || keys.includes("every")),
    },
  },
  "@brickkit/workflows": {
    values: [
      "Activity",
      "Workflow",
      "WorkflowEngine",
      "DurableClock",
      "DurableDeferred",
      "workflowEngine",
      "WORKFLOW_TABLE",
    ],
    types: ["WorkflowEngineOptions"],
    methods: {},
  },
  "@brickkit/files": {
    // `Brick.Files` is `files` as a value, and `Files` as a type.
    values: ["s3", "LOCAL_FILES_ROUTE"],
    types: [
      "Files",
      "FileDriver",
      "FileIdOptions",
      "ScopedFiles",
      "StoredFile",
      "S3StorageOptions",
      "FilesIn",
      "NamedFiles",
    ],
    methods: {},
  },
  "@brickkit/webhooks": {
    values: [
      "hmacSignature",
      "standardWebhooks",
      "stripeSignature",
      "twilioSignature",
    ],
    types: [
      "WebhookConfig",
      "WebhookRequest",
      "WebhookVerifier",
      "WebhookSecret",
      "WebhookSecretLookup",
      "HmacSignatureOptions",
      "StandardWebhooksOptions",
      "StripeSignatureOptions",
      "TwilioSignatureOptions",
    ],
    methods: {
      webhook: (keys) => keys.includes("verify") && keys.includes("execute"),
    },
  },
  "@brickkit/sockets": {
    values: ["SocketDenied", "localBroker", "redisBroker"],
    types: [
      "BrickSocketHandle",
      "BrickSocketSender",
      "SocketBroker",
      "SocketBrokerMessage",
      "SocketConfig",
      "SocketEmitArgs",
      "SocketEmitOptions",
      "SocketEventArgs",
      "SocketPayloads",
      "SocketReplay",
      "SocketSchema",
      "SocketSchemas",
      "RawSocket",
      "RawSocketConfig",
      "RawSocketFrame",
      "RawSocketHandle",
      "RawSocketMessage",
      "RawSocketPhase",
      "RedisBrokerOptions",
    ],
    methods: {
      socket: (keys) =>
        ["input", "output", "handlers"].every((key) => keys.includes(key)),
      rawSocket: (keys) => keys.includes("name") && keys.includes("message"),
    },
  },
  "@brickkit/telemetry": {
    // `telemetry` is new: core had only the option, and these types of it.
    values: [],
    types: ["TelemetryOptions", "OtlpOptions"],
    methods: {},
  },
};

const CORE = "@brickkit/core";
const FILES = "@brickkit/files";
const TELEMETRY = "@brickkit/telemetry";

/** The functions that the codemod follows through names: what core called each, and its package now. */
const MAKERS = {
  service: { core: "Service" },
  files: { core: "Files", now: [FILES, "files"] },
  s3: { core: "s3", now: [FILES, "s3"] },
} as const;
type Made = keyof typeof MAKERS;

const HANDLE =
  "write files(name, { driver }) of @brickkit/files, list it in the `uses` of a service, and take it out of your `layer`";

const AS_PART = `write use: [telemetry({ otlp })] of ${TELEMETRY}`;
const RECORDED =
  "is removed: it recorded spans in memory, and a dashboard and `brick dev` record them by themselves";

/** What nothing replaces one for one: only printed. */
const GONE = {
  methods: new Map([
    [
      "listSchedules",
      "`listSchedules` is gone: `app.events.schedules.list()` lists the schedules of an app",
    ],
    [
      "listSockets",
      "`listSockets` is gone: `app.definition.sockets` lists the sockets of an app",
    ],
    [
      "listRawSockets",
      "`listRawSockets` is gone: `app.rawSockets().routes` lists the raw sockets of an app",
    ],
  ]),
  types: new Map([
    [
      "FileStorage",
      `\`FileStorage\` is gone, a storage of files has a name now: ${HANDLE}`,
    ],
    [
      "StorageDriver",
      "`StorageDriver` is gone: use `KeyValueDriver`, or `FileDriver` of @brickkit/files",
    ],
    [
      "StorageOf",
      "`StorageOf` is gone: `Brick.Storage` returns a `KeyValueStorage`",
    ],
    [
      "RegisteredSocket",
      "`RegisteredSocket` is gone: `app.definition.sockets` lists the sockets of an app",
    ],
  ]),
  host: new Map([
    [
      "nextCron",
      "`nextCron` is gone: a schedule has `next(after)`, its first due time after a date",
    ],
  ]),
};

const packageOf = (name: string, kind: "export" | "method") =>
  Object.keys(MOVED).find((pkg) =>
    kind === "method"
      ? Object.hasOwn(MOVED[pkg]!.methods, name)
      : MOVED[pkg]!.values.includes(name) || MOVED[pkg]!.types.includes(name),
  );
const isType = (pkg: string, name: string) => MOVED[pkg]!.types.includes(name);

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** A name to import from a package. */
interface Wanted {
  imported: string;
  local: string;
  typeOnly: boolean;
}

/** A file, or one ts block of a Markdown file. */
interface Unit {
  source: Source;
  /** Where its text starts in the file. */
  offset: number;
  /** Where a position of `text` is in the file. */
  at: (position: number) => number;
  /** What each line of its block starts with in the file, such as `> `. `text` is without it. */
  prefix: string;
  text: string;
  /** What the compiler calls it. */
  id: string;
  /** Its path for the imports of other files: a block's is its `title`. */
  module?: string;
  /** The Markdown page it is on. */
  page?: string;
  ast: ts.SourceFile;
  edits: Edit[];
  /** What it has to import, by package. */
  wanted: Map<string, Wanted[]>;
}

const FENCE =
  /^([ \t]*(?:>[ \t]?)*)(```+|~~~+)[ \t]*(ts|tsx|typescript)\b([^\n]*)\n([\s\S]*?)^([ \t]*(?:>[ \t]?)*)\2[ \t]*$/gm;

const isMarkdown = (path: string) => /\.mdx?$/.test(path);

/** A block's body without the prefix of its lines, and where each position of it is in the file. */
function unprefixed(
  body: string,
  prefix: string,
  offset: number,
  closing: string,
) {
  /** Where each line starts in `text`, and how much of the file is left out up to there. */
  const starts: [number, number][] = [];
  let text = "";
  let cut = 0;
  for (const line of body.split(/^/m)) {
    let length = 0;
    while (length < prefix.length && line[length] === prefix[length]) length++;
    cut += length;
    starts.push([text.length, cut]);
    text += line.slice(length);
  }
  // The end of the block is after the prefix of its closing line.
  starts.push([text.length, cut + closing.length]);
  return {
    text,
    prefix,
    offset,
    at: (position: number) =>
      offset +
      position +
      (starts.findLast(([start]) => start <= position)?.[1] ?? 0),
  };
}

function unitsOf(source: Source) {
  if (!isMarkdown(source.path))
    return [
      {
        ...unprefixed(source.text, "", 0, ""),
        id: source.path,
        module: source.path,
      },
    ];
  return [...source.text.matchAll(FENCE)].map((match, index) => {
    const [whole, prefix, , language, meta, body, closing] = match;
    const title = /\btitle=(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(meta!);
    const path = title?.[1] ?? title?.[2] ?? title?.[3];
    return {
      ...unprefixed(
        body!,
        prefix!,
        match.index + whole.indexOf("\n") + 1,
        closing!,
      ),
      id: `${source.path}#${index}.${language === "tsx" ? "tsx" : "ts"}`,
      page: source.path,
      ...(path && { module: join(`${source.path}#`, path) }),
    };
  });
}

const walk = (node: ts.Node, visit: (node: ts.Node) => void) => {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};

const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node)
    ? unwrap(node.expression)
    : node;

const specifierOf = (
  node: ts.ImportDeclaration | ts.ExportDeclaration,
): string | undefined =>
  node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
    ? node.moduleSpecifier.text
    : undefined;

/** The import declaration that binds `node`. */
const importOf = (node: ts.Declaration) => {
  let at: ts.Node = node;
  while (!ts.isImportDeclaration(at) && !ts.isSourceFile(at)) at = at.parent;
  return ts.isImportDeclaration(at) ? at : undefined;
};

const nameOf = ({ name }: ts.ObjectLiteralElementLike) =>
  name && (ts.isIdentifier(name) || ts.isStringLiteral(name))
    ? name.text
    : undefined;

/** The names that the top level of a file or a block declares. */
const declared = (ast: ts.SourceFile): ts.Identifier[] => {
  const names = (name: ts.BindingName): ts.Identifier[] =>
    ts.isIdentifier(name)
      ? [name]
      : name.elements.flatMap((element) =>
          ts.isBindingElement(element) ? names(element.name) : [],
        );
  return ast.statements.flatMap((statement) => {
    if (ts.isVariableStatement(statement))
      return statement.declarationList.declarations.flatMap((entry) =>
        names(entry.name),
      );
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
      return statement.name ? [statement.name] : [];
    if (!ts.isImportDeclaration(statement)) return [];
    const { name, namedBindings } = statement.importClause ?? {};
    return [
      ...(name ? [name] : []),
      ...(!namedBindings
        ? []
        : ts.isNamespaceImport(namedBindings)
          ? [namedBindings.name]
          : namedBindings.elements.map((element) => element.name)),
    ];
  });
};

/** Whether an identifier can name a binding: it is not a key or a member. */
const isBinding = (id: ts.Identifier) => {
  const { parent } = id;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === id;
  if (ts.isQualifiedName(parent)) {
    // The names of `import("x").A.B` are those of `x`.
    let top: ts.Node = parent;
    while (ts.isQualifiedName(top)) top = top.parent;
    return parent.left === id && !ts.isImportTypeNode(top);
  }
  if (ts.isImportSpecifier(parent)) return parent.name === id;
  if (ts.isBindingElement(parent)) return parent.propertyName !== id;
  if (
    ts.isPropertyAssignment(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertySignature(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isMethodSignature(parent) ||
    ts.isEnumMember(parent)
  )
    return parent.name !== id;
  return true;
};

export function codemod(sources: readonly Source[]): CodemodResult {
  const left: Left[] = [];
  const converted: Record<string, number> = {};
  const count = (what: string) =>
    void (converted[what] = (converted[what] ?? 0) + 1);

  const units: Unit[] = sources.flatMap((source) =>
    unitsOf(source).map((part) => ({
      ...part,
      source,
      ast: undefined as never, // Set below, once the program exists.
      edits: [],
      wanted: new Map(),
    })),
  );
  const texts = new Map(units.map((unit) => [unit.id, unit.text]));
  const { leave, declarationOf } = compile(units, texts, left);

  // ---- Following names across files

  const byModule = new Map<string, Unit>();
  for (const unit of units)
    if (unit.module && !byModule.has(unit.module))
      byModule.set(unit.module, unit);
  /** The unit `specifier` names in `from`: a relative path, or `@/x` and `~/x` when one file alone can be it. */
  const moduleOf = (from: Unit, specifier: string): Unit | undefined => {
    const bare = specifier.replace(/\.[cm]?[jt]sx?$/, "");
    const endings = [".ts", ".tsx", ".mts", "/index.ts", "/index.tsx"];
    if (specifier.startsWith(".")) {
      if (!from.module) return undefined;
      const base = normalize(join(dirname(from.module), bare));
      for (const ending of ["", ...endings]) {
        const found = byModule.get(base + ending);
        if (found) return found;
      }
      return undefined;
    }
    const alias = /^[@~]\/(.+)$/.exec(bare)?.[1];
    if (!alias) return undefined;
    const found = [...byModule].filter(([path]) =>
      endings.some((ending) => path.endsWith(`/${alias}${ending}`)),
    );
    return found.length === 1 ? found[0]![1] : undefined;
  };

  /** Whether `node` is what @brickkit/core exports as `name`. */
  const isCoreExport = (unit: Unit, node: ts.Expression, name: string) => {
    if (ts.isIdentifier(node)) {
      const bound = declarationOf(node);
      return (
        !!bound &&
        ts.isImportSpecifier(bound) &&
        (bound.propertyName ?? bound.name).text === name &&
        specifierOf(importOf(bound)!) === CORE
      );
    }
    if (
      !ts.isPropertyAccessExpression(node) ||
      node.name.text !== name ||
      !ts.isIdentifier(node.expression)
    )
      return false;
    const bound = declarationOf(node.expression);
    // A block of docs without its import.
    if (!bound) return !!unit.page && node.expression.text === "Brick";
    return (
      ts.isNamespaceImport(bound) && specifierOf(importOf(bound)!) === CORE
    );
  };

  /** Whether `node` is what `from` exports as `name`, imported by itself or through a namespace. */
  const isImportOf = (node: ts.Expression, from: string, name: string) => {
    const member =
      ts.isPropertyAccessExpression(node) && node.name.text === name;
    const id = member ? node.expression : node;
    if (!ts.isIdentifier(id)) return false;
    const bound = declarationOf(id);
    return (
      !!bound &&
      (member
        ? ts.isNamespaceImport(bound)
        : ts.isImportSpecifier(bound) &&
          (bound.propertyName ?? bound.name).text === name) &&
      specifierOf(importOf(bound)!) === from
    );
  };

  /** Whether a parameter is what a plugin's `setup` receives. */
  const isSetupContext = (unit: Unit, parameter: ts.ParameterDeclaration) => {
    const fn = parameter.parent;
    if (fn.parameters[0] !== parameter) return false;
    const member = ts.isMethodDeclaration(fn) ? fn : fn.parent;
    if (
      !(ts.isPropertyAssignment(member) || ts.isMethodDeclaration(member)) ||
      !ts.isIdentifier(member.name)
    )
      return false;
    const object = member.parent;
    const call = object.parent;
    if (!ts.isCallExpression(call) || call.arguments[0] !== object)
      return false;
    const kind = member.name.text;
    const made = (name: string) => isCoreExport(unit, call.expression, name);
    return kind === "setup"
      ? made("ServicePlugin") || made("ResourcePlugin")
      : (kind === "service" || kind === "resource") && made("Plugin");
  };

  const exported = (
    kind: Made,
    unit: Unit,
    name: string,
    seen: Set<ts.Node | string>,
  ): boolean | undefined => {
    // Two files may export everything from each other.
    const asked = `${unit.id} ${name}`;
    if (seen.has(asked)) return undefined;
    seen.add(asked);
    for (const statement of unit.ast.statements) {
      if (ts.isExportAssignment(statement) && name === "default")
        return isMade(kind, unit, statement.expression, seen);
      if (ts.isVariableStatement(statement)) {
        const node = statement.declarationList.declarations.find(
          (entry) => ts.isIdentifier(entry.name) && entry.name.text === name,
        );
        if (node?.initializer)
          return isMade(kind, unit, node.initializer, seen);
      }
      if (!ts.isExportDeclaration(statement)) continue;
      const { exportClause } = statement;
      const specifier = specifierOf(statement);
      const target = specifier ? moduleOf(unit, specifier) : undefined;
      if (exportClause && ts.isNamedExports(exportClause)) {
        const element = exportClause.elements.find(
          (entry) => entry.name.text === name,
        );
        if (!element) continue;
        const from = element.propertyName ?? element.name;
        if (specifier)
          return !!target && exported(kind, target, from.text, seen);
        return ts.isIdentifier(from) && isMade(kind, unit, from, seen);
      }
      if (target && exported(kind, target, name, seen)) return true;
    }
    return undefined;
  };

  /** Whether an expression is certainly what `kind` makes. */
  const isMade = (
    kind: Made,
    unit: Unit,
    expression: ts.Expression,
    seen = new Set<ts.Node | string>(),
  ): boolean => {
    const node = unwrap(expression);
    if (seen.has(node)) return false;
    seen.add(node);
    if (ts.isConditionalExpression(node))
      return [node.whenTrue, node.whenFalse].every((branch) =>
        isMade(kind, unit, branch, new Set(seen)),
      );
    if (ts.isCallExpression(node)) {
      const maker: { core: string; now?: readonly [string, string] } =
        MAKERS[kind];
      return (
        isCoreExport(unit, node.expression, maker.core) ||
        (!!maker.now && isImportOf(node.expression, ...maker.now))
      );
    }
    // `context.service` of a plugin's setup.
    if (ts.isPropertyAccessExpression(node)) {
      if (kind !== "service") return false;
      if (node.name.text !== "service" || !ts.isIdentifier(node.expression))
        return false;
      const bound = declarationOf(node.expression);
      return !!bound && ts.isParameter(bound) && isSetupContext(unit, bound);
    }
    if (!ts.isIdentifier(node)) return false;
    const bound = declarationOf(node);
    if (!bound) {
      // A later block of a page uses what the nearest earlier one declares.
      const earlier = units.filter(
        (other) =>
          !!unit.page && other.page === unit.page && other.offset < unit.offset,
      );
      for (const other of earlier.reverse()) {
        const name = declared(other.ast).find((id) => id.text === node.text);
        if (name) return isMade(kind, other, name, seen);
      }
      return false;
    }
    if (ts.isVariableDeclaration(bound))
      return !!bound.initializer && isMade(kind, unit, bound.initializer, seen);
    if (ts.isBindingElement(bound)) {
      if (kind !== "service") return false;
      const key = bound.propertyName ?? bound.name;
      if (!ts.isIdentifier(key) || key.text !== "service") return false;
      const holder = bound.parent.parent;
      if (ts.isParameter(holder)) return isSetupContext(unit, holder);
      if (!ts.isVariableDeclaration(holder) || !holder.initializer)
        return false;
      const from = holder.initializer;
      const context = ts.isIdentifier(from) ? declarationOf(from) : undefined;
      return (
        !!context && ts.isParameter(context) && isSetupContext(unit, context)
      );
    }
    if (ts.isImportSpecifier(bound) || ts.isImportClause(bound)) {
      const specifier = specifierOf(importOf(bound)!);
      const target = specifier ? moduleOf(unit, specifier) : undefined;
      const name = ts.isImportClause(bound)
        ? "default"
        : (bound.propertyName ?? bound.name).text;
      return !!target && !!exported(kind, target, name, seen);
    }
    return false;
  };

  const isService = (unit: Unit, expression: ts.Expression) =>
    isMade("service", unit, expression);

  /**
   * Whether a value may be a Brick service, or the config of one, that the
   * codemod cannot read: it comes from the app's own code, not from a package.
   */
  const mayBeOurs = (
    expression: ts.Expression,
    seen = new Set<ts.Node>(),
  ): boolean => {
    const node = unwrap(expression);
    if (
      ts.isCallExpression(node) ||
      ts.isAwaitExpression(node) ||
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    )
      return mayBeOurs(node.expression, seen);
    if (!ts.isIdentifier(node)) return false;
    const bound = declarationOf(node);
    if (!bound) return true;
    if (seen.has(bound)) return false;
    seen.add(bound);
    if (ts.isParameter(bound) || ts.isBindingElement(bound)) return true;
    if (ts.isFunctionDeclaration(bound)) return true;
    if (ts.isVariableDeclaration(bound))
      return !bound.initializer || mayBeOurs(bound.initializer, seen);
    if (ts.isImportSpecifier(bound) || ts.isImportClause(bound))
      return /^(\.|[@~]\/)/.test(specifierOf(importOf(bound)!) ?? "");
    return false;
  };

  /** Whether a config that the codemod does not rewrite may hold `key`. A `workflow: false` does not count, and `unread` is the answer for what it cannot read. */
  const mayHold = (
    expression: ts.Expression,
    key: "workflow" | "telemetry" | "use",
    unread = true,
    seen = new Set<ts.Node>(),
  ): boolean => {
    const node = unwrap(expression);
    if (seen.has(node)) return false;
    seen.add(node);
    if (ts.isObjectLiteralExpression(node))
      return node.properties.some((entry) =>
        ts.isSpreadAssignment(entry)
          ? mayHold(entry.expression, key, unread, seen)
          : nameOf(entry) === key &&
            !(
              key === "workflow" &&
              ts.isPropertyAssignment(entry) &&
              entry.initializer.kind === ts.SyntaxKind.FalseKeyword
            ),
      );
    if (ts.isConditionalExpression(node))
      return (
        mayHold(node.whenTrue, key, unread, seen) ||
        mayHold(node.whenFalse, key, unread, seen)
      );
    if (ts.isBinaryExpression(node))
      return (
        mayHold(node.right, key, unread, seen) ||
        (node.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken &&
          mayHold(node.left, key, unread, seen))
      );
    if (ts.isIdentifier(node)) {
      if (node.text === "undefined") return false;
      const bound = declarationOf(node);
      return bound && ts.isVariableDeclaration(bound) && bound.initializer
        ? mayHold(bound.initializer, key, unread, seen)
        : unread;
    }
    return (
      unread &&
      node.kind !== ts.SyntaxKind.FalseKeyword &&
      node.kind !== ts.SyntaxKind.NullKeyword
    );
  };

  /** The service and the config of a call that makes a listener or a schedule. */
  const madeBy = (node: ts.Node) => {
    if (!ts.isCallExpression(node)) return undefined;
    const { expression: callee, arguments: args } = node;
    if (ts.isPropertyAccessExpression(callee))
      return args.length === 1 &&
        (callee.name.text === "listener" || callee.name.text === "schedule")
        ? { service: callee.expression, config: args[0]! }
        : undefined;
    if (!ts.isIdentifier(callee) || args.length !== 2) return undefined;
    const bound = declarationOf(callee);
    const imported =
      bound && ts.isImportSpecifier(bound)
        ? (bound.propertyName ?? bound.name).text
        : callee.text;
    return imported === "schedule"
      ? { service: args[0]!, config: args[1]! }
      : undefined;
  };

  for (const unit of units) {
    const { ast } = unit;
    const edit = (start: number, end: number, text: string) =>
      void unit.edits.push({ start, end, text });
    const imports = ast.statements.filter(ts.isImportDeclaration);
    const quote =
      imports[0]?.moduleSpecifier.getText(ast).startsWith("'") === true
        ? "'"
        : '"';
    const semi =
      !imports[0] || imports[0].getText(ast).endsWith(";") ? ";" : "";
    const newline = unit.source.text.includes("\r\n") ? "\r\n" : "\n";

    const identifiers: ts.Identifier[] = [];
    walk(ast, (node) => {
      if (ts.isIdentifier(node)) identifiers.push(node);
    });

    const want = (pkg: string, entry: Wanted) => {
      const list = unit.wanted.get(pkg) ?? [];
      unit.wanted.set(pkg, list);
      const same = list.find(
        (other) =>
          other.imported === entry.imported && other.local === entry.local,
      );
      if (same) same.typeOnly &&= entry.typeOnly;
      else list.push(entry);
    };

    // What the file imports from the packages already, and what moves with its own name.
    const has = new Map<string, Wanted>();
    for (const node of imports) {
      const bindings = node.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      const from = specifierOf(node)!;
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        const pkg =
          from === CORE ? packageOf(imported, "export") : MOVED[from] && from;
        if (!pkg) continue;
        const typeOnly = node.importClause!.isTypeOnly || element.isTypeOnly;
        const known = has.get(`${pkg} ${imported}`);
        // A value import serves a type too, and not the other way around.
        if (!known || (known.typeOnly && !typeOnly))
          has.set(`${pkg} ${imported}`, {
            imported,
            local: element.name.text,
            typeOnly,
          });
      }
    }

    /** Whether `id` names something where `at` is, or anywhere without it. */
    const binds = (id: ts.Identifier, at?: ts.Node) => {
      if (!isBinding(id)) return false;
      if (!at) return true;
      // A parameter, and what reads it, reaches only into its function.
      let node: ts.Node = declarationOf(id) ?? id;
      while (
        ts.isIdentifier(node) ||
        ts.isBindingElement(node) ||
        ts.isObjectBindingPattern(node) ||
        ts.isArrayBindingPattern(node)
      )
        node = node.parent;
      if (!ts.isParameter(node)) return true;
      const fn = node.parent;
      return fn.pos <= at.pos && at.end <= fn.end;
    };
    const taken = (name: string, at?: ts.Node) =>
      identifiers.some((id) => id.text === name && binds(id, at));
    /** The local name of `imported` from `pkg`, after asking for its import. `undefined` when none is free. */
    const localFor = (
      pkg: string,
      imported: string,
      typeOnly: boolean,
      at?: ts.Node,
    ) => {
      const known = has.get(`${pkg} ${imported}`);
      if (known && (!known.typeOnly || typeOnly)) {
        // Another declaration of that name would hide the import.
        const hidden = identifiers.some((id) => {
          if (id.text !== known.local || !binds(id, at)) return false;
          const bound = declarationOf(id);
          return !!bound && !ts.isImportSpecifier(bound);
        });
        if (!hidden) return known.local;
        return undefined;
      }
      const prefixed = isType(pkg, imported)
        ? `Brick${imported}`
        : `brick${imported[0]!.toUpperCase()}${imported.slice(1)}`;
      const local = [imported, prefixed].find((name) => {
        const own = unit.wanted.get(pkg)?.find((entry) => entry.local === name);
        if (own && own.imported !== imported) return false;
        return !taken(name, at);
      });
      if (local) want(pkg, { imported, local, typeOnly });
      return local;
    };

    // ---- service.schedule(...) and service.webhook(...)

    walk(ast, (node) => {
      if (ts.isImportSpecifier(node)) {
        const gone = GONE.host.get((node.propertyName ?? node.name).text);
        if (gone && specifierOf(importOf(node)!) === `${CORE}/host`)
          leave(unit, node, gone);
      }
      // `const { schedule } = service`
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const key = node.propertyName ?? node.name;
        const holder = node.parent.parent;
        if (
          !ts.isIdentifier(key) ||
          !ts.isVariableDeclaration(holder) ||
          !holder.initializer ||
          !isService(unit, holder.initializer)
        )
          return;
        const gone = GONE.methods.get(key.text);
        if (gone) leave(unit, node, gone);
        const pkg = packageOf(key.text, "method");
        if (pkg)
          leave(
            unit,
            node,
            `\`.${key.text}\` is taken out of a service: write ${key.text}(service, { ... }) and import { ${key.text} } from "${pkg}"`,
          );
      }
      if (!ts.isPropertyAccessExpression(node)) return;
      const method = node.name.text;
      const gone = GONE.methods.get(method);
      if (
        gone &&
        (isService(unit, node.expression) || mayBeOurs(node.expression))
      )
        leave(unit, node, gone);
      const pkg = packageOf(method, "method");
      if (!pkg) return;
      const receiver = node.expression;
      const call =
        ts.isCallExpression(node.parent) && node.parent.expression === node
          ? node.parent
          : undefined;
      if (!isService(unit, receiver)) {
        if (!call || call.arguments.length !== 1) return;
        const config = unwrap(call.arguments[0]!);
        const keys = ts.isObjectLiteralExpression(config)
          ? config.properties.map((entry) =>
              entry.name && ts.isIdentifier(entry.name) ? entry.name.text : "",
            )
          : undefined;
        const bound = ts.isIdentifier(receiver)
          ? declarationOf(receiver)
          : undefined;
        // A parameter, a file that was not given, or what a call returned: it may well be a service.
        const open =
          ts.isCallExpression(receiver) || (!!bound && mayBeOurs(receiver));
        const looksLikeOurs = keys
          ? ts.isObjectLiteralExpression(config) &&
            (config.properties.some(ts.isSpreadAssignment) ||
              MOVED[pkg]!.methods[method]!(keys))
          : open &&
            (ts.isIdentifier(config) ||
              ((ts.isPropertyAccessExpression(config) ||
                ts.isElementAccessExpression(config) ||
                ts.isCallExpression(config)) &&
                mayBeOurs(config)));
        if (looksLikeOurs)
          leave(
            unit,
            node,
            `cannot tell whether \`${receiver.getText(ast)}\` is a Brick service: if it is, write ${method}(${receiver.getText(ast)}, { ... }) and import { ${method} } from "${pkg}"`,
          );
        return;
      }
      const by = (why: string) =>
        leave(
          unit,
          node,
          `${why}: write ${method}(service, { ... }) and import { ${method} } from "${pkg}"`,
        );
      if (!call) return by(`\`.${method}\` is taken as a value`);
      const paren = call
        .getChildren(ast)
        .find((child) => child.kind === ts.SyntaxKind.OpenParenToken)!;
      const between = unit.text.slice(receiver.getEnd(), paren.getEnd());
      if (
        call.arguments.length !== 1 ||
        call.typeArguments ||
        node.questionDotToken ||
        call.questionDotToken ||
        between.includes("/")
      )
        return by("this call has more than a config to move");
      const local = localFor(pkg, method, false, call);
      if (!local) return by(`\`${method}\` is the name of something else here`);
      const start = receiver.getStart(ast);
      edit(start, start, `${local}(`);
      edit(receiver.getEnd(), paren.getEnd(), ", ");
      count(`${method}s moved to a function`);
    });

    // ---- workflow: true

    /** Removes a property and its comma, and its line when nothing else is on it. */
    const remove = (property: ts.ObjectLiteralElementLike) => {
      const { properties } = property.parent as ts.ObjectLiteralExpression;
      let start = property.getStart(ast);
      let end = property.getEnd();
      const comma = /^[ \t]*,/.exec(unit.text.slice(end))?.[0];
      end += comma?.length ?? 0;
      const lineStart = unit.text.lastIndexOf("\n", start) + 1;
      const rest = /^[ \t]*\r?\n/.exec(unit.text.slice(end))?.[0];
      const previous = properties[properties.indexOf(property) - 1];
      if (rest && !unit.text.slice(lineStart, start).trim()) {
        start = lineStart;
        end += rest.length;
      } else if (comma) end += /^[ \t]*/.exec(unit.text.slice(end))![0].length;
      else if (
        previous &&
        !/\/[/*]/.test(unit.text.slice(previous.getEnd(), start))
      )
        start = previous.getEnd();
      edit(start, end, "");
    };

    /** Writes `run` as `run: durable(run)`, or says why it cannot. */
    const wrap = (run: ts.ObjectLiteralElementLike): string | undefined => {
      if (
        !ts.isPropertyAssignment(run) &&
        !ts.isShorthandPropertyAssignment(run) &&
        !ts.isMethodDeclaration(run)
      )
        return "`run` is not written as a value";
      const value = ts.isPropertyAssignment(run)
        ? unwrap(run.initializer)
        : run;
      if (
        ts.isFunctionLike(value) &&
        ts.getCombinedModifierFlags(value) & ts.ModifierFlags.Async
      )
        return "`run` is async, and a durable `run` is an Effect or a generator";
      if (
        ts.isCallExpression(value) &&
        isImportOf(value.expression, "@brickkit/workflows", "durable")
      )
        return undefined;
      const local = localFor("@brickkit/workflows", "durable", false);
      if (!local) return "`durable` is the name of something else here";
      if (ts.isShorthandPropertyAssignment(run))
        edit(run.getStart(ast), run.getEnd(), `run: ${local}(run)`);
      else {
        if (ts.isMethodDeclaration(run))
          edit(
            run.getStart(ast),
            run.name.getEnd(),
            `run: ${local}(function${run.asteriskToken ? "*" : ""} `,
          );
        else {
          const start = run.initializer.getStart(ast);
          edit(start, start, `${local}(`);
        }
        edit(run.getEnd(), run.getEnd(), ")");
      }
      return undefined;
    };

    // ---- Files

    const option = (object: ts.ObjectLiteralExpression, name: string) =>
      object.properties.find((entry) => nameOf(entry) === name);

    const listOf = (entry: ts.ObjectLiteralElementLike) => {
      const value = ts.isPropertyAssignment(entry) && unwrap(entry.initializer);
      return value && ts.isArrayLiteralExpression(value) ? value : undefined;
    };

    const append = (list: ts.ArrayLiteralExpression, text: string) => {
      const last = list.elements.at(-1);
      const end = last?.getEnd() ?? list.getStart(ast) + 1;
      edit(end, end, last ? `, ${text}` : text);
    };

    /** Moves `files` of a service into its `uses`, or says why it cannot. */
    const intoUses = (
      options: ts.ObjectLiteralExpression,
      property: ts.ObjectLiteralElementLike,
    ): string | undefined => {
      if (options.properties.some(ts.isSpreadAssignment))
        return "a spread here may have a `uses` of its own";
      const uses = option(options, "uses");
      if (!uses) {
        if (ts.isPropertyAssignment(property))
          edit(property.name.getStart(ast), property.name.getEnd(), "uses");
        else if (ts.isShorthandPropertyAssignment(property))
          edit(property.getStart(ast), property.getEnd(), "uses: files");
        else return "it is not written as a value";
        return undefined;
      }
      const from = listOf(property);
      const to = listOf(uses);
      if (
        !from ||
        !to ||
        !from.elements.every(ts.isIdentifier) ||
        /\/[/*]/.test(from.getText(ast))
      )
        return "`uses` and `files` are not two lists of names";
      const names = from.elements.map((e) => e.getText(ast)).join(", ");
      if (names) append(to, names);
      remove(property);
      return undefined;
    };

    const filesOptions = (node: ts.CallExpression) => {
      const [first, second] = node.arguments;
      const is = (name: string) => isCoreExport(unit, node.expression, name);
      const config = is("Service") ? second : first;
      if (!config) return;
      const options = unwrap(config);
      if (!ts.isObjectLiteralExpression(options)) return;
      if (is("Storage")) {
        const driver = option(options, "driver");
        const value =
          driver && ts.isPropertyAssignment(driver)
            ? driver.initializer
            : driver && ts.isShorthandPropertyAssignment(driver)
              ? driver.name
              : undefined;
        if (value && isMade("s3", unit, value))
          leave(
            unit,
            node,
            'a storage of files has a name now, which only you can choose: write files("name", { driver: s3(...) }) of @brickkit/files, list it in the `uses` of a service, and take it out of your `layer`',
          );
        return;
      }
      const property = option(options, "files");
      if (!property) return;
      if (is("App"))
        leave(
          unit,
          property,
          `\`files\` of Brick.App is gone, it finds them in the \`uses\` of its services: ${HANDLE}`,
        );
      if (!is("Service")) return;
      const why = intoUses(options, property);
      if (why)
        leave(
          unit,
          property,
          `\`files\` of a service is gone: move its entries into \`uses\` by hand, ${why}`,
        );
      else count("files of a service moved into uses");
    };

    walk(ast, (node) => {
      // `build.trim.remove` of a brick.config.ts.
      if (
        ts.isStringLiteral(node) &&
        [
          "brick:workflows",
          "brick:files",
          "brick:webhooks",
          "brick:sockets",
        ].includes(node.text) &&
        ts.isArrayLiteralExpression(node.parent)
      )
        leave(
          unit,
          node,
          `the build refuses \`${node.text}\`: remove it, an app without @brickkit/${node.text.slice("brick:".length)} has none of it`,
        );

      // `receipts.Driver`: the files are the key of their driver now.
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === "Driver" &&
        isMade("files", unit, node.expression)
      ) {
        edit(node.expression.getEnd(), node.getEnd(), "");
        count("Driver keys made the files");
      }

      if (ts.isCallExpression(node)) filesOptions(node);

      const made = madeBy(node);
      if (made) {
        const config = unwrap(made.config);
        const written =
          ts.isObjectLiteralExpression(config) &&
          config.properties.some((entry) => nameOf(entry) === "workflow");
        if (
          !written &&
          isService(unit, made.service) &&
          mayHold(config, "workflow")
        )
          leave(
            unit,
            made.config,
            "cannot tell whether this config has `workflow`: if it is true, write `run: durable(run)` and remove it",
          );
      }

      if (!ts.isObjectLiteralExpression(node)) return;
      const property = node.properties.find(
        (entry) => nameOf(entry) === "workflow",
      );
      if (!property) return;
      let outer: ts.Expression = node;
      while (
        ts.isExpression(outer.parent) &&
        unwrap(outer.parent) === (node as ts.Expression)
      )
        outer = outer.parent;
      const call = madeBy(outer.parent);
      const at = call?.config === outer ? call : undefined;
      const keys = node.properties.map(nameOf);
      const shaped =
        keys.includes("run") &&
        ["on", "every", "cron"].some((key) => keys.includes(key));
      // Another library has a `listener` and a `schedule` too.
      const certain =
        (!!at && isService(unit, at.service)) ||
        (ts.isCallExpression(outer.parent) &&
          outer.parent.arguments[1] === outer &&
          isImportOf(
            outer.parent.expression,
            "@brickkit/schedules",
            "schedule",
          ));
      if (!certain) {
        if (shaped)
          leave(
            unit,
            property,
            "cannot tell whether this is a config of Brick: if it is, remove `workflow`, and if it was true write `run: durable(run)`",
          );
        return;
      }
      const value = ts.isPropertyAssignment(property)
        ? unwrap(property.initializer).kind
        : undefined;
      if (value === ts.SyntaxKind.FalseKeyword) {
        const before = node.properties.slice(
          0,
          node.properties.indexOf(property),
        );
        if (!before.some(ts.isSpreadAssignment)) return remove(property);
        return leave(
          unit,
          property,
          "`workflow: false` may override a `workflow` of the spread before it: check what is spread, then remove it",
        );
      }
      const run = node.properties.find((entry) => nameOf(entry) === "run");
      const why =
        value !== ts.SyntaxKind.TrueKeyword
          ? "it is not written as `true` or `false` here"
          : !at
            ? "this config is not written in the call that makes it"
            : !run
              ? "`run` is not written here"
              : wrap(run);
      if (why)
        return leave(
          unit,
          property,
          `\`workflow: true\` is now \`run: durable(run)\` from "@brickkit/workflows": change it by hand, ${why}`,
        );
      remove(property);
      count("workflow: true made a durable(run)");
    });

    // ---- Brick.scheduleTable and the types

    /** How often each namespace import of core is used, and how often a use moved. */
    const spaces = new Map<ts.Declaration, { uses: number; moved: number }>();
    for (const node of imports) {
      const bindings = node.importClause?.namedBindings;
      if (
        specifierOf(node) === CORE &&
        bindings &&
        ts.isNamespaceImport(bindings)
      )
        spaces.set(bindings, { uses: 0, moved: 0 });
    }
    /** Whether a qualified name is the value of a `typeof`. */
    const ofTypeof = (node: ts.Node): boolean =>
      ts.isQualifiedName(node.parent)
        ? ofTypeof(node.parent)
        : ts.isTypeQueryNode(node.parent);
    const member = (node: ts.Node, object: ts.Node, name: ts.Node) => {
      let imported = (name as ts.Identifier).text;
      const pkg = packageOf(imported, "export");
      if (!ts.isIdentifier(object)) return;
      const bound = declarationOf(object);
      const space = bound && spaces.get(bound);
      // A block of docs without its import.
      if (!space && !(unit.page && !bound && object.text === "Brick")) return;
      const gone = GONE.types.get(imported);
      if (gone) leave(unit, node, gone);
      if (!pkg) return;
      if (
        imported === "Files" &&
        (ts.isPropertyAccessExpression(node) || ofTypeof(node))
      )
        imported = "files";
      const local = localFor(pkg, imported, isType(pkg, imported));
      if (!local)
        return leave(
          unit,
          node,
          `\`${imported}\` is the name of something else here: import it from "${pkg}" under another name`,
        );
      edit(node.getStart(ast), node.getEnd(), local);
      if (space) space.moved++;
      count("names taken from their new package");
    };
    walk(ast, (node) => {
      if (ts.isPropertyAccessExpression(node))
        member(node, node.expression, node.name);
      else if (ts.isQualifiedName(node)) member(node, node.left, node.right);
      else if (ts.isIdentifier(node) && !ts.isNamespaceImport(node.parent)) {
        const bound = declarationOf(node);
        const space = bound && spaces.get(bound);
        if (space) space.uses++;
      } else if (ts.isImportTypeNode(node)) {
        const { argument } = node;
        // `import("@brickkit/core").Workflow.Workflow` moves by its first name.
        let { qualifier } = node;
        while (qualifier && ts.isQualifiedName(qualifier))
          qualifier = qualifier.left;
        if (
          !qualifier ||
          !ts.isLiteralTypeNode(argument) ||
          !ts.isStringLiteral(argument.literal) ||
          argument.literal.text !== CORE
        )
          return;
        const pkg = packageOf(qualifier.text, "export");
        if (!pkg) return;
        const { literal } = argument;
        const mark = literal.getText(ast)[0]!;
        edit(literal.getStart(ast), literal.getEnd(), `${mark}${pkg}${mark}`);
        count("names taken from their new package");
      }
    });

    // ---- telemetry of Brick.App

    /** Whether `otlp` is certainly there: `telemetry()` throws without it. */
    const isSet = (expression: ts.Expression): boolean => {
      const node = unwrap(expression);
      if (ts.isObjectLiteralExpression(node)) return true;
      if (!ts.isIdentifier(node))
        return node.kind === ts.SyntaxKind.TrueKeyword;
      const bound = declarationOf(node);
      return (
        !!bound &&
        ts.isVariableDeclaration(bound) &&
        !!(ts.getCombinedNodeFlags(bound) & ts.NodeFlags.Const) &&
        !!bound.initializer &&
        isSet(bound.initializer)
      );
    };

    /** The text of `node` with its edits made, which are taken off the list: for a move. */
    const textOf = (node: ts.Node) => {
      const [start, end] = [node.getStart(ast), node.getEnd()];
      const inside = unit.edits.filter((e) => e.start >= start && e.end <= end);
      unit.edits = unit.edits.filter((e) => !inside.includes(e));
      let text = "";
      let at = start;
      for (const e of inside.sort((a, b) => a.start - b.start)) {
        text += unit.text.slice(at, e.start) + e.text;
        at = e.end;
      }
      return text + unit.text.slice(at, end);
    };

    const intoUse = (call: ts.CallExpression) => {
      const config = call.arguments[0];
      if (!config) return;
      const options = unwrap(config);
      const literal = ts.isObjectLiteralExpression(options)
        ? options
        : undefined;
      const property = literal && option(literal, "telemetry");
      // Beside a `telemetry`, any spread that cannot be read is in the way.
      // Without one, only a `telemetry` that can be seen is worth a line.
      const hidden = literal
        ? literal.properties.some(
            (entry) =>
              ts.isSpreadAssignment(entry) &&
              (property
                ? mayHold(entry.expression, "telemetry") ||
                  mayHold(entry.expression, "use")
                : mayHold(entry.expression, "telemetry", false)),
          )
        : mayHold(options, "telemetry", false);
      if (hidden)
        return leave(
          unit,
          property ?? config,
          `cannot tell what \`telemetry\` and \`use\` of these options end up as: if they have a \`telemetry\` with an \`otlp\`, ${AS_PART}, and remove it in any case`,
        );
      if (!property) return;
      const by = (why: string) =>
        leave(
          unit,
          property,
          `\`telemetry\` of Brick.App is gone: ${AS_PART}, ${why}`,
        );
      if (!ts.isPropertyAssignment(property))
        return by("it is not written as a value here");
      const value = unwrap(property.initializer);
      const note =
        value.kind === ts.SyntaxKind.FalseKeyword
          ? "`telemetry: false` is removed: there is nothing to turn off, except under `brick dev`, where spans are always recorded now"
          : value.kind === ts.SyntaxKind.TrueKeyword
            ? `\`telemetry: true\` ${RECORDED}`
            : value.getText(ast).replace(/\s/g, "") === "{}"
              ? `\`telemetry: {}\` ${RECORDED}`
              : undefined;
      if (note) {
        // Takes back the edits inside it.
        textOf(property);
        remove(property);
        return leave(unit, property, note);
      }
      const [otlp, more] = ts.isObjectLiteralExpression(value)
        ? value.properties
        : [];
      const set =
        otlp && !more && nameOf(otlp) === "otlp"
          ? ts.isPropertyAssignment(otlp)
            ? otlp.initializer
            : ts.isShorthandPropertyAssignment(otlp)
              ? otlp.name
              : undefined
          : undefined;
      if (!set || !isSet(set))
        return by(
          "with an `otlp` that is certainly there, as it throws without one",
        );
      const uses = option(literal, "use");
      const list = uses && listOf(uses);
      if (uses && !list) return by("`use` is not written as a list here");
      const local = localFor(TELEMETRY, "telemetry", false, call);
      if (!local) return by("`telemetry` is the name of something else here");
      const { name, initializer } = property;
      if (list) {
        append(list, `${local}(${textOf(initializer)})`);
        remove(property);
      } else {
        const start = initializer.getStart(ast);
        edit(name.getStart(ast), name.getEnd(), "use");
        edit(start, start, `[${local}(`);
        edit(initializer.getEnd(), initializer.getEnd(), ")]");
      }
      count("telemetry options made a part in use");
    };

    // After the names inside the option have moved, as its text may move too.
    walk(ast, (node) => {
      if (
        ts.isCallExpression(node) &&
        isCoreExport(unit, node.expression, "App")
      )
        intoUse(node);
      // Options of an app that are written apart from the call.
      if (!ts.isObjectLiteralExpression(node)) return;
      const property = option(node, "telemetry");
      let call = node.parent;
      while (ts.isExpression(call) && unwrap(call) === node) call = call.parent;
      if (
        property &&
        option(node, "services") &&
        !(
          ts.isCallExpression(call) &&
          isCoreExport(unit, call.expression, "App")
        )
      )
        leave(
          unit,
          property,
          `cannot tell whether these are options of Brick.App: if they are, its \`telemetry\` is gone, and with an \`otlp\` you ${AS_PART}`,
        );
    });

    // ---- Imports and re-exports

    const endOfLine = (end: number) => {
      const rest = /^[ \t]*\r?\n/.exec(unit.text.slice(end));
      return end + (rest?.[0].length ?? 0);
    };
    /** The statements that are removed whole, where the new imports can go. */
    const removed: ts.ImportDeclaration[] = [];

    /** The import of core's `Files`, a value and a type, as `files` and the type `Files`. */
    const importFiles = (element: ts.ImportSpecifier) => {
      const uses = identifiers.filter(
        (id) => id.parent !== element && declarationOf(id) === element,
      );
      const values = uses.filter((id) => !ts.isTypeReferenceNode(id.parent));
      const local = element.name.text;
      const type = { imported: "Files", local, typeOnly: true };
      if (!values.length) return want(FILES, type);
      // An alias keeps the name the file gave it.
      if (element.propertyName)
        return want(FILES, { imported: "files", local, typeOnly: false });
      if (values.length < uses.length) want(FILES, type);
      const next = localFor(FILES, "files", false);
      if (!next)
        return leave(
          unit,
          element,
          '`files` is the name of something else here: import it from "@brickkit/files" under another name',
        );
      for (const id of values)
        if (ts.isExportSpecifier(id.parent))
          leave(
            unit,
            id,
            "`Files` is `files` now: export it, and change the files that import it from here",
          );
        else edit(id.getStart(ast), id.getEnd(), next);
    };

    for (const node of imports) {
      if (specifierOf(node) !== CORE || !node.importClause) continue;
      const clause = node.importClause;
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        const space = spaces.get(bindings)!;
        if (!space.moved) continue;
        // Every use is a member that moved.
        if (space.uses === space.moved && !clause.name) removed.push(node);
        continue;
      }
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const element of bindings.elements) {
        const gone = GONE.types.get(
          (element.propertyName ?? element.name).text,
        );
        if (gone) leave(unit, element, gone);
      }
      const moving = bindings.elements.filter((element) =>
        packageOf((element.propertyName ?? element.name).text, "export"),
      );
      if (!moving.length) continue;
      const whole = moving.length === bindings.elements.length && !clause.name;
      if (whole && /\/[/*]/.test(bindings.getText(ast))) {
        // The new import would drop the comments.
        leave(
          unit,
          node,
          `this import has a comment: move ${moving.map((e) => e.name.text).join(", ")} to its new package by hand`,
        );
        continue;
      }
      for (const element of moving) {
        const imported = (element.propertyName ?? element.name).text;
        const typeOnly = clause.isTypeOnly || element.isTypeOnly;
        if (imported === "Files" && !typeOnly) importFiles(element);
        else
          want(packageOf(imported, "export")!, {
            imported,
            local: element.name.text,
            typeOnly,
          });
        count("names taken from their new package");
      }
      const staying = bindings.elements.filter(
        (element) => !moving.includes(element),
      );
      if (!staying.length && !clause.name) {
        removed.push(node);
        continue;
      }
      if (!staying.length) edit(clause.name!.getEnd(), bindings.getEnd(), "");
      else {
        // Those before one that stays take their comma with them, and the
        // tail of the list goes from the last one that stays.
        const { elements } = bindings;
        const last = staying.at(-1)!;
        for (const element of moving)
          if (element.pos < last.pos) {
            const next = elements[elements.indexOf(element) + 1]!;
            // A comment on the next one stays with it.
            const comment = /\/[/*]/.test(
              unit.text.slice(next.pos, next.getStart(ast)),
            );
            edit(
              element.getStart(ast),
              comment ? next.pos : next.getStart(ast),
              "",
            );
          }
        if (moving.some((element) => element.pos > last.pos))
          edit(last.getEnd(), elements.at(-1)!.getEnd(), "");
      }
    }

    for (const node of ast.statements) {
      if (!ts.isExportDeclaration(node) || specifierOf(node) !== CORE) continue;
      const { exportClause } = node;
      if (!exportClause || !ts.isNamedExports(exportClause)) continue;
      const moving = exportClause.elements.filter((element) => {
        const name = (element.propertyName ?? element.name).text;
        const gone = GONE.types.get(name);
        if (gone) leave(unit, element, gone);
        if (name !== "Files" || node.isTypeOnly || element.isTypeOnly)
          return !!packageOf(name, "export");
        leave(
          unit,
          element,
          '`Files` is now `files` and the type `Files` of "@brickkit/files": write this re-export by hand',
        );
        return false;
      });
      if (!moving.length) continue;
      if (/\/[/*]/.test(exportClause.getText(ast))) {
        // The rewrite below would drop the comments.
        leave(
          unit,
          node,
          `this re-export has a comment: move ${moving.map((e) => e.name.text).join(", ")} to its new package by hand`,
        );
        continue;
      }
      const staying = exportClause.elements.filter(
        (element) => !moving.includes(element),
      );
      const type = node.isTypeOnly ? "type " : "";
      const lines = Object.keys(MOVED).flatMap((pkg) => {
        const own = moving.filter(
          (element) =>
            packageOf((element.propertyName ?? element.name).text, "export") ===
            pkg,
        );
        return own.length
          ? [
              `export ${type}{ ${own.map((e) => e.getText(ast)).join(", ")} } from ${quote}${pkg}${quote}${semi}`,
            ]
          : [];
      });
      if (staying.length)
        lines.unshift(
          `export ${type}{ ${staying.map((e) => e.getText(ast)).join(", ")} } from ${quote}${CORE}${quote}${semi}`,
        );
      edit(node.getStart(ast), node.getEnd(), lines.join(newline));
      count("names taken from their new package");
    }

    const lines: string[] = [];
    for (const [pkg, entries] of unit.wanted) {
      // One import of the package the file has takes the new names.
      const existing = imports.find(
        (node) =>
          specifierOf(node) === pkg &&
          !node.importClause?.isTypeOnly &&
          node.importClause?.namedBindings &&
          ts.isNamedImports(node.importClause.namedBindings) &&
          node.importClause.namedBindings.elements.length > 0,
      );
      const present = new Set(
        imports
          .filter((node) => specifierOf(node) === pkg)
          .flatMap((node) => {
            const bindings = node.importClause?.namedBindings;
            return bindings && ts.isNamedImports(bindings)
              ? bindings.elements.map((element) => element.name.text)
              : [];
          }),
      );
      const fresh = entries.filter((entry) => !present.has(entry.local));
      if (!fresh.length) continue;
      const allTypes = fresh.every((entry) => entry.typeOnly);
      const written = (entry: Wanted) =>
        `${entry.typeOnly && (existing || !allTypes) ? "type " : ""}${
          entry.imported === entry.local
            ? entry.local
            : `${entry.imported} as ${entry.local}`
        }`;
      const names = fresh.map(written).join(", ");
      if (existing) {
        const bindings = existing.importClause!
          .namedBindings as ts.NamedImports;
        const end = bindings.elements.at(-1)!.getEnd();
        edit(end, end, `, ${names}`);
      } else
        lines.push(
          `import ${allTypes ? "type " : ""}{ ${names} } from ${quote}${pkg}${quote}${semi}`,
        );
    }
    const text = lines.join(newline);
    removed.forEach((node, index) => {
      if (index === 0 && text) edit(node.getStart(ast), node.getEnd(), text);
      else edit(node.getStart(ast), endOfLine(node.getEnd()), "");
    });
    if (text && !removed.length) {
      // After the last import of a package, above the app's own files.
      const after =
        imports.findLast((node) => !/^(\.|[@~]\/)/.test(specifierOf(node)!)) ??
        imports.at(-1);
      if (after) {
        // Past a comment that ends its line.
        const end =
          ts.getTrailingCommentRanges(unit.text, after.getEnd())?.at(-1)?.end ??
          after.getEnd();
        edit(end, end, `${newline}${text}`);
      } else {
        const first = ast.statements[0];
        let at = first?.getStart(ast) ?? 0;
        // Above the comments of the first statement, up to a blank line.
        const comments =
          (first && ts.getLeadingCommentRanges(unit.text, first.pos)) || [];
        for (const comment of comments.reverse()) {
          if (/\n[ \t\r]*\n/.test(unit.text.slice(comment.end, at))) break;
          at = comment.pos;
        }
        // Ahead of a call that is rewritten at the same place.
        unit.edits.unshift({
          start: at,
          end: at,
          text: `${text}${newline}${newline}`,
        });
      }
    }
  }

  const changed = new Map<string, string>();
  for (const source of sources) {
    const edits = units
      .filter((unit) => unit.source === source)
      .flatMap((unit) =>
        unit.edits.map((edit) => ({
          start: unit.at(edit.start),
          end: unit.at(edit.end),
          // A blank line of a quote has no space after its `>`.
          text: edit.text.replace(
            /\n(?=(\r?\n)?)/g,
            (_, blank) => `\n${blank ? unit.prefix.trimEnd() : unit.prefix}`,
          ),
        })),
      )
      .sort((a, b) => a.start - b.start || a.end - b.end);
    if (!edits.length) continue;
    let text = "";
    let at = 0;
    for (const edit of edits) {
      text += source.text.slice(at, edit.start) + edit.text;
      at = edit.end;
    }
    changed.set(source.path, text + source.text.slice(at));
  }
  left.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  return { changed, converted, left };
}

const SECTIONS = ["dependencies", "peerDependencies", "devDependencies"];

/** The package.json text with `pkg` beside @brickkit/core at its range, or `undefined` when there is nothing to add. */
function withDependency(text: string, pkg: string): string | undefined {
  const json = JSON.parse(text);
  if (SECTIONS.some((section) => json[section]?.[pkg])) return undefined;
  const section = SECTIONS.find((name) => json[name]?.[CORE]);
  if (!section) return undefined;
  const from = text.indexOf(`"${section}"`);
  const entry = /\n?([ \t]*)"@brickkit\/core"\s*:\s*("(?:[^"\\]|\\.)*")/g;
  entry.lastIndex = from;
  const match = entry.exec(text);
  // A path, a link or a tarball of core is not one of the package.
  if (!match || /^"(?!workspace:|catalog:)[^"]*[:/]/.test(match[2]!))
    return undefined;
  const end = match.index + match[0].length;
  const gap = match[0].startsWith("\n") ? `\n${match[1]}` : " ";
  return `${text.slice(0, end)},${gap}"${pkg}": ${match[2]}${text.slice(end)}`;
}

/**
 * The new text of each package.json that needs a package the changed files now
 * import: the nearest one above the file that lists @brickkit/core.
 */
export function packagesFor(
  changed: ReadonlyMap<string, string>,
): Map<string, string> {
  const result = new Map<string, string>();
  for (const [path, text] of changed) {
    if (isMarkdown(path)) continue;
    const needed = Object.keys(MOVED).filter((pkg) =>
      new RegExp(`(from\\s+|import\\()["']${pkg}["']`).test(text),
    );
    if (!needed.length) continue;
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      const file = join(dir, "package.json");
      if (existsSync(file)) {
        const before = result.get(file) ?? readFileSync(file, "utf8");
        const json = JSON.parse(before);
        if (SECTIONS.some((section) => json[section]?.[CORE])) {
          for (const pkg of needed) {
            const next = withDependency(result.get(file) ?? before, pkg);
            if (next) result.set(file, next);
          }
          break;
        }
      }
      if (dir === dirname(dir)) break;
    }
  }
  return result;
}

if (import.meta.main) {
  const paths = process.argv.slice(2);
  if (!paths.length) {
    console.error("Usage: bun scripts/codemod-packages.ts <file or folder>...");
    process.exit(1);
  }
  const { changed, converted, left } = codemod(
    filesOf(paths.map((path) => resolve(path))).map((path) => ({
      path,
      text: readFileSync(path, "utf8"),
    })),
  );
  const packages = packagesFor(changed);
  for (const [path, text] of [...changed, ...packages])
    writeFileSync(path, text);
  const at = (path: string) => relative(process.cwd(), path);
  for (const { path, line, reason } of left)
    console.log(`${at(path)}:${line} ${reason}`);
  console.log(
    `\n${changed.size} files changed. ${left.length} places printed above: read each one.`,
  );
  for (const [what, times] of Object.entries(converted))
    console.log(`  ${times} ${what}`);
  for (const path of packages.keys()) console.log(`Added to ${at(path)}.`);
  if (
    [...packages.values()].some((text) =>
      /"@brickkit\/core"\s*:\s*"catalog:/.test(text),
    )
  )
    console.log(
      `Your versions come from a catalog: add the new packages to it, beside ${CORE}.`,
    );
  if (changed.size)
    console.log(
      "Check that your package.json lists each @brickkit package you now import, and run `bun install`.",
    );
  console.log("Then run your formatter and `tsc`, which finds what is left.");
}
