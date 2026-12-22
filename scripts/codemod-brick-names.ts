// Rewrites an app from the `define*` functions of Brick 0.17 to the `Brick.*`
// names, in .ts and .tsx files and in the ts blocks of .md and .mdx files.
//
//   bun scripts/codemod-brick-names.ts <file or folder>...
//
// Give it the whole app at once: the name of a database, and the service a
// listener moves to, are read from other files. A second run changes nothing.
// What it is not certain of stays as it is, and is printed as `file:line reason`.
// It does not format: run your formatter after it.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import {
  basename,
  dirname,
  join,
  normalize,
  relative,
  resolve,
} from "node:path";
import { Glob } from "bun";
import { ts } from "ts-morph";

export interface Source {
  path: string;
  text: string;
}

/** A place the codemod leaves to a person. */
export interface Left {
  path: string;
  line: number;
  reason: string;
}

/** `names` renames, `parts` moves listeners and schedules onto their service, `config` turns `defineSecret` into Effect's `Config`. */
type Pass = "names" | "parts" | "config";

export interface CodemodOptions {
  /** Whether an import specifier is Brick's: this repo's own tests import it by path. */
  isCore?: (specifier: string) => boolean;
  passes?: readonly Pass[];
}

export interface CodemodResult {
  /** The new text of each file that changes, by path. */
  changed: Map<string, string>;
  /** How many places each kind of change touched. */
  converted: Record<string, number>;
  left: Left[];
}

const RENAMED: Record<string, string> = {
  brick: "App",
  defineService: "Service",
  defineDatabase: "Database",
  defineMiddleware: "Middleware",
  defineStorage: "Storage",
  definePlugin: "Plugin",
  definePatch: "Patch",
  defineServicePlugin: "ServicePlugin",
  defineResourcePlugin: "ResourcePlugin",
  BrickApp: "App",
  BrickOptions: "AppOptions",
};

const ATTACHED: Record<string, "listener" | "schedule"> = {
  defineListener: "listener",
  defineSchedule: "schedule",
};

const NO_SECRETS =
  "is gone: tests set values with a ConfigProvider layer, and an app gives one in its `layer`";
const REMOVED: Record<string, string> = {
  defineListener: "declare it on its service: service.listener({ ... })",
  defineSchedule: "declare it on its service: service.schedule({ ... })",
  defineAction: "declare it on its service: service.action({ ... })",
  defineTool: "declare it on its service: service.tool({ ... })",
  defineResource: "declare it on its service: service.resource({ ... })",
  defineEvents:
    "declare the events on their service, `events: { ... }`, and read service.events",
  defineSecret: "use Effect's Config",
  SecretRef: "is gone: use the type Config.Config from effect",
  SecretOptions: "is gone: use Effect's Config",
  SecretValidator: "is gone: check the value with Config.schema",
  SecretSource: "is gone: use Effect's ConfigProvider",
  envSource: "is gone: use Effect's ConfigProvider",
  resolveSecrets: "is gone: the app checks every Config when it starts",
  listSecrets: "is gone",
  overrideSecret: NO_SECRETS,
  resetSecrets: NO_SECRETS,
};

/** The names no other library is likely to have: in a block of docs without its import, they are Brick's. */
const OWN_NAMES = new Set([
  ...Object.keys(RENAMED),
  ...Object.keys(REMOVED).filter((name) => name.startsWith("define")),
]);

/** The options that take a `Config`, by the function they are an option of. */
const TAKES_CONFIG: Record<string, readonly string[]> = {
  defineDatabase: ["sqlite", "postgres"],
  Database: ["sqlite", "postgres"],
  hmacSignature: ["secret"],
  standardWebhooks: ["secret"],
  stripeSignature: ["secret"],
  twilioSignature: ["authToken"],
  redis: ["url"],
  redisBroker: ["url"],
  s3: [
    "bucket",
    "accessKeyId",
    "secretAccessKey",
    "sessionToken",
    "region",
    "endpoint",
  ],
};

interface Edit {
  start: number;
  end: number;
  text: string | (() => string);
}

/** A file, or one ts block of a Markdown file. */
interface Unit {
  source: Source;
  /** Where its text starts in the file. */
  offset: number;
  text: string;
  /** What the compiler calls it. */
  id: string;
  /** Its path for the imports of other files: a block's is its `title`. */
  module?: string;
  /** The Markdown page it is on. */
  page?: string;
  ast: ts.SourceFile;
  refs: Ref[];
  edits: Edit[];
  imports: CoreImport[];
  /** What the file calls Brick's namespace, or will. */
  namespace: string;
  /** `Brick` is something else here, so nothing is changed. */
  clash: boolean;
  /** The names that stay imported, for the calls left as they are. */
  residual: Set<string>;
  /** Lines to add after the imports. */
  added: Set<string>;
  /** Names added to an import the file has. */
  joined: Set<string>;
  usesNamespace: boolean;
}

interface CoreImport {
  node: ts.ImportDeclaration;
  typeOnly: boolean;
  namespace?: string;
  names: { local: string; imported: string; typeOnly: boolean; text: string }[];
}

/** A use of something Brick exports. `node` is `defineService`, or `Brick.defineService` whole. */
interface Ref {
  unit: Unit;
  node: ts.Node;
  /** The name Brick exports it under. */
  name: string;
}

const FENCE =
  /^([ \t]*(?:>[ \t]?)*)(```+|~~~+)[ \t]*(ts|tsx|typescript)\b([^\n]*)\n([\s\S]*?)^[ \t]*(?:>[ \t]?)*\2[ \t]*$/gm;

function blocksOf(source: Source) {
  return [...source.text.matchAll(FENCE)].map((match, index) => {
    const [whole, , fence, language, meta, body] = match;
    const title = /\btitle=(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(meta!);
    const path = title?.[1] ?? title?.[2] ?? title?.[3];
    return {
      text: body!,
      offset:
        match.index +
        whole.length -
        whole.slice(whole.lastIndexOf(fence!)).length -
        // The closing fence's own indentation.
        /[ \t>]*$/.exec(whole.slice(0, whole.lastIndexOf(fence!)))![0].length -
        body!.length,
      id: `${source.path}#${index}.${language === "tsx" ? "tsx" : "ts"}`,
      ...(path && { module: join(`${source.path}#`, path) }),
    };
  });
}

const isMarkdown = (path: string) => /\.mdx?$/.test(path);
const isTest = (path: string) =>
  /\.(test|spec)\.[cm]?tsx?$/.test(path) ||
  /(^|\/)(tests?|__tests__)\//.test(path);

export function codemod(
  sources: readonly Source[],
  options: CodemodOptions = {},
): CodemodResult {
  const isCore =
    options.isCore ?? ((specifier: string) => specifier === "@brickkit/core");
  const passes = new Set<Pass>(options.passes ?? ["names", "parts", "config"]);
  const left: Left[] = [];
  const converted: Record<string, number> = {};
  const count = (what: string) =>
    void (converted[what] = (converted[what] ?? 0) + 1);

  const units: Unit[] = [];
  const texts = new Map<string, string>();
  for (const source of sources) {
    const parts = isMarkdown(source.path)
      ? blocksOf(source)
      : [
          {
            text: source.text,
            offset: 0,
            id: source.path,
            module: source.path,
          },
        ];
    for (const part of parts) {
      texts.set(part.id, part.text);
      units.push({
        ...part,
        source,
        ...(isMarkdown(source.path) && { page: source.path }),
        refs: [],
        edits: [],
        imports: [],
        namespace: "Brick",
        clash: false,
        residual: new Set(),
        added: new Set(),
        joined: new Set(),
        usesNamespace: false,
      } as unknown as Unit);
    }
  }
  const program = ts.createProgram({
    rootNames: [...texts.keys()],
    options: {
      noResolve: true,
      noLib: true,
      types: [],
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.ESNext,
      // A block without an import is a module too: its names are its own.
      moduleDetection: ts.ModuleDetectionKind.Force,
    },
    host: {
      fileExists: (path) => texts.has(path),
      readFile: (path) => texts.get(path),
      getSourceFile: (path, target) =>
        texts.has(path)
          ? ts.createSourceFile(path, texts.get(path)!, target, true)
          : undefined,
      getDefaultLibFileName: () => "lib.d.ts",
      writeFile: () => {},
      getCurrentDirectory: () => "/",
      getCanonicalFileName: (path) => path,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
    },
  });
  const checker = program.getTypeChecker();
  for (const unit of units) unit.ast = program.getSourceFile(unit.id)!;

  const leave = (unit: Unit, node: ts.Node, reason: string) =>
    void left.push({
      path: unit.source.path,
      line: unit.source.text
        .slice(0, unit.offset + node.getStart(unit.ast))
        .split("\n").length,
      reason,
    });

  /** What an identifier is bound to in its file, or `undefined` for a name the file does not declare. */
  const declarationOf = (id: ts.Identifier): ts.Declaration | undefined => {
    const { parent } = id;
    const symbol = ts.isShorthandPropertyAssignment(parent)
      ? checker.getShorthandAssignmentValueSymbol(parent)
      : ts.isExportSpecifier(parent)
        ? checker.getExportSpecifierLocalTargetSymbol(parent)
        : checker.getSymbolAtLocation(id);
    return symbol?.declarations?.[0];
  };
  /** Whether an identifier names a value or a type, and is not a key or a member. */
  const isUse = (id: ts.Identifier) => {
    const { parent } = id;
    if (ts.isPropertyAccessExpression(parent)) return parent.expression === id;
    if (ts.isQualifiedName(parent)) return parent.left === id;
    if (ts.isImportSpecifier(parent) || ts.isNamespaceImport(parent))
      return false;
    if (ts.isExportSpecifier(parent))
      return (
        !parent.parent.parent.moduleSpecifier &&
        (parent.propertyName ?? parent.name) === id
      );
    if (ts.isShorthandPropertyAssignment(parent)) return true;
    if (ts.isBindingElement(parent)) return parent.initializer === id;
    return (parent as { name?: ts.Node }).name !== id;
  };
  const walk = (node: ts.Node, visit: (node: ts.Node) => void) => {
    visit(node);
    ts.forEachChild(node, (child) => walk(child, visit));
  };
  const named = (unit: Unit, text: string) => {
    const found: ts.Identifier[] = [];
    if (unit.text.includes(text))
      walk(unit.ast, (node) => {
        if (ts.isIdentifier(node) && node.text === text) found.push(node);
      });
    return found;
  };

  // What each file imports from Brick, and where it uses it.
  const pageNames = new Map<string, Map<string, string>>();
  for (const unit of units) {
    for (const node of unit.ast.statements) {
      if (
        !ts.isImportDeclaration(node) ||
        !ts.isStringLiteral(node.moduleSpecifier) ||
        !isCore(node.moduleSpecifier.text) ||
        !node.importClause
      )
        continue;
      const { importClause: clause } = node;
      const typeOnly = clause.isTypeOnly;
      const bindings = clause.namedBindings;
      const names =
        bindings && ts.isNamedImports(bindings)
          ? bindings.elements.map((element) => ({
              local: element.name.text,
              imported: (element.propertyName ?? element.name).text,
              typeOnly: typeOnly || element.isTypeOnly,
              text: element.getText(unit.ast),
            }))
          : [];
      unit.imports.push({
        node,
        typeOnly,
        names,
        ...(bindings &&
          ts.isNamespaceImport(bindings) && { namespace: bindings.name.text }),
      });
      if (unit.page) {
        const known = pageNames.get(unit.page) ?? new Map<string, string>();
        pageNames.set(unit.page, known);
        for (const { local, imported } of names)
          if (!known.has(local)) known.set(local, imported);
      }
    }
  }
  for (const unit of units) {
    const existing = unit.imports.find((entry) => entry.namespace);
    if (existing) unit.namespace = existing.namespace!;
    else
      unit.clash = named(unit, "Brick").some((id) =>
        isUse(id)
          ? declarationOf(id) !== undefined || !unit.page
          : declarationOf(id) !== undefined,
      );
    const spaces = new Map(
      unit.imports.flatMap((entry) =>
        entry.namespace ? [[entry.namespace, entry.node] as const] : [],
      ),
    );
    const names = new Map(
      unit.imports.flatMap((entry) =>
        entry.names.map((name) => [name.local, name.imported] as const),
      ),
    );
    const known = unit.page ? pageNames.get(unit.page) : undefined;
    walk(unit.ast, (node) => {
      if (ts.isImportTypeNode(node)) {
        const { argument, qualifier } = node;
        if (
          qualifier &&
          ts.isIdentifier(qualifier) &&
          ts.isLiteralTypeNode(argument) &&
          ts.isStringLiteral(argument.literal) &&
          isCore(argument.literal.text)
        ) {
          const next = RENAMED[qualifier.text];
          if (next && passes.has("names")) replace(unit, qualifier, next);
          else if (REMOVED[qualifier.text])
            leave(unit, node, `${qualifier.text} ${REMOVED[qualifier.text]}`);
        }
        return;
      }
      if (!ts.isIdentifier(node) || !isUse(node)) return;
      const { text, parent } = node;
      if (spaces.has(text)) {
        if (!isImported(declarationOf(node))) return;
        if (ts.isPropertyAccessExpression(parent) && parent.expression === node)
          unit.refs.push({ unit, node: parent, name: parent.name.text });
        else if (ts.isQualifiedName(parent) && parent.left === node)
          unit.refs.push({ unit, node: parent, name: parent.right.text });
        return;
      }
      const imported = names.get(text);
      if (imported !== undefined) {
        if (isImported(declarationOf(node)))
          unit.refs.push({ unit, node, name: imported });
        return;
      }
      if (!unit.page || declarationOf(node)) return;
      const own =
        known?.get(text) ??
        (OWN_NAMES.has(text) &&
        (text !== "brick" ||
          (ts.isCallExpression(parent) && parent.expression === node))
          ? text
          : undefined);
      if (own !== undefined) unit.refs.push({ unit, node, name: own });
    });
    if (unit.clash && unit.refs.length)
      leave(
        unit,
        unit.imports[0]?.node ?? unit.refs[0]!.node,
        "`Brick` is already the name of something else in this file, so nothing here was changed: rename that one and run this again",
      );
    walk(unit.ast, (node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        ts.isStringLiteral(node.arguments[0]) &&
        isCore(node.arguments[0].text)
      )
        leave(
          unit,
          node,
          "import() of Brick: rename what it takes from the module by hand",
        );
      if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        isCore(node.moduleSpecifier.text) &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause)
      )
        for (const element of node.exportClause.elements) {
          const { text } = element.propertyName ?? element.name;
          if (RENAMED[text] || REMOVED[text])
            leave(
              unit,
              element,
              `re-exports ${text}, which is ${RENAMED[text] ? `now ${RENAMED[text]}` : "gone"}`,
            );
        }
    });
  }

  function isImported(declaration: ts.Declaration | undefined) {
    return (
      !!declaration &&
      (ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration))
    );
  }
  function replace(unit: Unit, node: ts.Node, text: string | (() => string)) {
    unit.edits.push({
      start: node.getStart(unit.ast),
      end: node.getEnd(),
      text,
    });
  }
  /** `unit`'s text from `start` to `end`, with the edits inside it. */
  function render(unit: Unit, start: number, end: number, outer?: Edit) {
    let text = "";
    let at = start;
    const inside = unit.edits
      .filter(
        (edit) => edit !== outer && edit.start >= start && edit.end <= end,
      )
      // An insertion first, then the widest: it says what becomes of the edits inside it.
      .sort(
        (a, b) =>
          a.start - b.start ||
          Number(b.end === b.start) - Number(a.end === a.start) ||
          b.end - a.end,
      );
    for (const edit of inside) {
      if (edit.start < at) {
        // Two removals side by side share the comma between them.
        if (edit.text === "" && edit.end > at) at = edit.end;
        continue;
      }
      text += unit.text.slice(at, edit.start);
      text += typeof edit.text === "string" ? edit.text : edit.text();
      at = edit.end;
    }
    return text + unit.text.slice(at, end);
  }

  // ---- Following names across files

  const byModule = new Map<string, Unit[]>();
  for (const unit of units)
    if (unit.module)
      byModule.set(unit.module, [...(byModule.get(unit.module) ?? []), unit]);
  /** The unit `specifier` names in `from`: a relative path, or `@/x` and `~/x` when one file alone can be it. */
  const moduleOf = (from: Unit, specifier: string): Unit | undefined => {
    const bare = specifier.replace(/\.[cm]?[jt]sx?$/, "");
    const endings = [".ts", ".tsx", ".mts", "/index.ts", "/index.tsx"];
    if (specifier.startsWith(".")) {
      if (!from.module) return undefined;
      const base = normalize(join(dirname(from.module), bare));
      for (const ending of ["", ...endings]) {
        const found = byModule.get(base + ending);
        // A page shows a file more than once: the version before this block, else the first after it.
        if (found)
          return (
            found.findLast((unit) => unit.offset < from.offset) ?? found[0]
          );
      }
      return undefined;
    }
    const alias = /^[@~]\/(.+)$/.exec(bare)?.[1];
    if (!alias) return undefined;
    const found = [...byModule].filter(([path]) =>
      endings.some((ending) => path.endsWith(`/${alias}${ending}`)),
    );
    return found.length === 1 ? found[0]![1][0] : undefined;
  };
  type Const = { unit: Unit; node: ts.VariableDeclaration };
  const exportOf = (unit: Unit, name: string, depth = 0): Const | undefined => {
    if (depth > 5) return undefined;
    for (const statement of unit.ast.statements) {
      if (ts.isVariableStatement(statement)) {
        const node = statement.declarationList.declarations.find(
          (entry) => ts.isIdentifier(entry.name) && entry.name.text === name,
        );
        if (node) return { unit, node };
      }
      if (ts.isExportDeclaration(statement)) {
        const { moduleSpecifier, exportClause } = statement;
        const target =
          moduleSpecifier && ts.isStringLiteral(moduleSpecifier)
            ? moduleOf(unit, moduleSpecifier.text)
            : undefined;
        if (exportClause && ts.isNamedExports(exportClause)) {
          const element = exportClause.elements.find(
            (entry) => entry.name.text === name,
          );
          const from = element && (element.propertyName ?? element.name).text;
          if (from && target) return exportOf(target, from, depth + 1);
          if (from && !moduleSpecifier && from !== name)
            return exportOf(unit, from, depth + 1);
        } else if (target) {
          const found = exportOf(target, name, depth + 1);
          if (found) return found;
        }
      }
    }
    return undefined;
  };
  /** The `const` an identifier stands for, in this file or the one it is imported from. */
  const constOf = (unit: Unit, id: ts.Identifier): Const | undefined => {
    const node = declarationOf(id);
    if (!node) {
      // A later block of a page uses what an earlier one declares.
      if (!unit.page) return undefined;
      const earlier = units.filter(
        (other) =>
          other.page === unit.page &&
          other.offset < unit.offset &&
          exportOf(other, id.text),
      );
      return earlier.length ? exportOf(earlier.at(-1)!, id.text) : undefined;
    }
    if (ts.isVariableDeclaration(node)) return { unit, node };
    if (!ts.isImportSpecifier(node)) return undefined;
    const from = node.parent.parent.parent as ts.ImportDeclaration;
    const target = ts.isStringLiteral(from.moduleSpecifier)
      ? moduleOf(unit, from.moduleSpecifier.text)
      : undefined;
    return target && exportOf(target, (node.propertyName ?? node.name).text);
  };
  /** Every use of a `const`, in its file and the files that import it. */
  const usesOf = (target: Const): { unit: Unit; node: ts.Identifier }[] => {
    const name = (target.node.name as ts.Identifier).text;
    return units.flatMap((unit) => {
      const locals = new Set([name]);
      for (const statement of unit.ast.statements)
        if (
          ts.isImportDeclaration(statement) &&
          statement.importClause?.namedBindings &&
          ts.isNamedImports(statement.importClause.namedBindings)
        )
          for (const element of statement.importClause.namedBindings.elements)
            if (element.propertyName?.text === name)
              locals.add(element.name.text);
      return [...locals].flatMap((local) =>
        named(unit, local)
          .filter(
            (node) => isUse(node) && constOf(unit, node)?.node === target.node,
          )
          .map((node) => ({ unit, node })),
      );
    });
  };

  const refs = units.flatMap((unit) => (unit.clash ? [] : unit.refs));
  /** The call that `ref` is the callee of. */
  const callOf = ({ node }: Ref) =>
    ts.isCallExpression(node.parent) && node.parent.expression === node
      ? node.parent
      : undefined;
  const refOfCall = new Map(
    refs.flatMap((ref) => {
      const call = callOf(ref);
      return call ? [[call as ts.Node, ref] as const] : [];
    }),
  );
  const property = (object: ts.Node | undefined, name: string) =>
    object && ts.isObjectLiteralExpression(object)
      ? object.properties.find(
          (entry) =>
            entry.name &&
            (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)) &&
            entry.name.text === name,
        )
      : undefined;
  const valueOf = (
    entry: ts.ObjectLiteralElementLike | undefined,
  ): ts.Expression | undefined =>
    entry && ts.isPropertyAssignment(entry)
      ? entry.initializer
      : entry && ts.isShorthandPropertyAssignment(entry)
        ? entry.name
        : undefined;
  /** Removes an item of an object, with its comma and the space around it. A comment there stays: it may be about what stays. */
  const removeItem = (
    unit: Unit,
    items: ts.NodeArray<ts.Node>,
    index: number,
  ) => {
    const item = items[index]!;
    const next = items[index + 1];
    const previous = items[index - 1];
    let start = item.getStart(unit.ast);
    let end = item.getEnd();
    if (next) {
      // Between two items there is only a comma, space and comments.
      const comment = unit.text
        .slice(end, next.getStart(unit.ast))
        .indexOf("/");
      end = comment < 0 ? next.getStart(unit.ast) : end + comment;
    } else if (
      previous &&
      !unit.text.slice(previous.getEnd(), start).includes("/")
    )
      start = previous.getEnd();
    else if (items.hasTrailingComma)
      unit.edits.push({ start: items.end - 1, end: items.end, text: "" });
    unit.edits.push({ start, end, text: "" });
  };
  /** The uses a pass has dealt with: converted, or left to a person. */
  const settled = new Set<ts.Node>();
  const keep = (ref: Ref, reason: string) => {
    leave(ref.unit, ref.node, reason);
    ref.unit.residual.add(ref.name);
    settled.add(ref.node);
  };
  const isTopLevel = ({ node }: Const) =>
    ts.isVariableStatement(node.parent.parent) &&
    ts.isSourceFile(node.parent.parent.parent);
  const isExported = (target: Const) =>
    isTopLevel(target) &&
    ((target.node.parent.parent as ts.VariableStatement).modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    ) ??
      false);

  // ---- Services, and the databases they name

  const services = refs.flatMap((ref) => {
    const call = callOf(ref);
    if (!call || !["defineService", "Service"].includes(ref.name)) return [];
    const parent = call.parent;
    return [
      {
        unit: ref.unit,
        call,
        name: call.arguments[0],
        options: call.arguments[1],
        ...(ts.isVariableDeclaration(parent) &&
          ts.isIdentifier(parent.name) && { node: parent }),
      },
    ];
  });
  type Service = (typeof services)[number];
  /** The first service that uses each database, by the call that makes the database. */
  const userOf = new Map<ts.Node, Service>();
  for (const service of services) {
    const value = valueOf(property(service.options, "database"));
    const call =
      value && ts.isIdentifier(value)
        ? constOf(service.unit, value)?.node.initializer
        : value;
    if (call && !userOf.has(call)) userOf.set(call, service);
  }

  if (passes.has("names"))
    for (const ref of refs) {
      if (ref.name !== "defineDatabase") continue;
      const { unit } = ref;
      const call = callOf(ref);
      if (!call) {
        keep(ref, "defineDatabase(config) is now Database(name, config)");
        continue;
      }
      const [config] = call.arguments;
      if (!config || !ts.isObjectLiteralExpression(config)) {
        keep(
          ref,
          "the database's config is not written in the call: write Brick.Database(name, config), with the name first",
        );
        continue;
      }
      const given = property(config, "name");
      const start = config.getStart(unit.ast);
      if (given) {
        const value = valueOf(given);
        if (!value) {
          keep(ref, "the database's name is not a plain value: pass it first");
          continue;
        }
        const text = value.getText(unit.ast);
        removeItem(unit, config.properties, config.properties.indexOf(given));
        unit.edits.push({ start, end: start, text: `${text}, ` });
      } else {
        const spread = config.properties.some(ts.isSpreadAssignment);
        const user = userOf.get(call);
        const name = user?.name;
        if (spread || !name || !ts.isStringLiteralLike(name)) {
          keep(
            ref,
            spread
              ? "the database's name may come from the spread: pass it first"
              : `no service with a plain name was found to use this database. Give Brick.Database the name of its folder of migrations, which was the name of the first service that uses it`,
          );
          continue;
        }
        unit.edits.push({
          start,
          end: start,
          text: `${JSON.stringify(name.text)}, `,
        });
        count("databases named after their service");
      }
    }

  // ---- Listeners and schedules

  interface Listed {
    unit: Unit;
    kind: "listener" | "schedule";
    array: ts.ArrayLiteralExpression;
    element: ts.Expression;
    /** The options object that holds `events`. */
    app: ts.ObjectLiteralExpression;
  }
  /** Whether an object is an app's options, and not data that also has `events`. */
  const isApp = (node: ts.ObjectLiteralExpression) => {
    const call = node.parent;
    return (
      !!property(node, "services") ||
      (ts.isCallExpression(call) &&
        (["brick", "App"].includes(refOfCall.get(call)?.name ?? "") ||
          /(^|\.)TestApp\.layer$/.test(call.expression.getText())))
    );
  };
  const lists: {
    unit: Unit;
    kind: "listener" | "schedule";
    array: ts.ArrayLiteralExpression;
    app: ts.ObjectLiteralExpression;
  }[] = [];
  const listed = new Map<ts.Node, Listed[]>();
  const attached = new Set<ts.Expression>();
  if (passes.has("parts")) {
    for (const unit of units)
      if (!unit.clash && /\b(listeners|schedules)\b/.test(unit.text))
        walk(unit.ast, (node) => {
          if (!ts.isObjectLiteralExpression(node) || !isApp(node)) return;
          const events = valueOf(property(node, "events"));
          for (const kind of ["listener", "schedule"] as const) {
            const value = valueOf(property(events, `${kind}s`));
            if (!value) continue;
            if (!ts.isArrayLiteralExpression(value)) {
              leave(
                unit,
                value,
                `events.${kind}s is gone, and its list is not written here: declare each on its service, service.${kind}({ ... })`,
              );
              continue;
            }
            lists.push({ unit, kind, array: value, app: node });
            for (const element of value.elements) {
              const call = ts.isIdentifier(element)
                ? constOf(unit, element)?.node.initializer
                : element;
              const name = call && refOfCall.get(call)?.name;
              if (!call || !name || ATTACHED[name] !== kind) {
                leave(
                  unit,
                  element,
                  `events.${kind}s is gone: declare this on its service, service.${kind}({ ... })`,
                );
                continue;
              }
              listed.set(call, [
                ...(listed.get(call) ?? []),
                { unit, kind, array: value, element, app: node },
              ]);
            }
          }
        });

    const serviceOf = (unit: Unit, node: ts.Node) =>
      ts.isIdentifier(node)
        ? services.find(
            (service) =>
              service.node && service.node === constOf(unit, node)?.node,
          )
        : undefined;
    /** The services an app's options list, or `undefined` when they are not written there. */
    const servedBy = (unit: Unit, app: ts.ObjectLiteralExpression) => {
      const value = valueOf(property(app, "services"));
      if (!value || !ts.isArrayLiteralExpression(value)) return undefined;
      const found = value.elements.map((element) => serviceOf(unit, element));
      return found.every((service) => service !== undefined)
        ? (found as Service[])
        : undefined;
    };
    /** The service of the folder the file is in, as `services/<name>/` holds one `<name>.service.ts`. */
    const folderService = (unit: Unit): Service | undefined => {
      if (unit.page || !unit.module) return undefined;
      for (let dir = dirname(unit.module); ; dir = dirname(dir)) {
        const here = services.filter(
          (service) =>
            service.unit.module &&
            dirname(service.unit.module) === dir &&
            /\.service\.[cm]?tsx?$/.test(service.unit.module),
        );
        if (here.length) return here.length === 1 ? here[0] : undefined;
        if (dir === dirname(dir)) return undefined;
      }
    };
    const importsOf = (unit: Unit) =>
      unit.ast.statements.flatMap((statement) => {
        if (
          !ts.isImportDeclaration(statement) ||
          statement.importClause?.isTypeOnly ||
          !ts.isStringLiteral(statement.moduleSpecifier)
        )
          return [];
        const target = moduleOf(unit, statement.moduleSpecifier.text);
        return target ? [target] : [];
      });
    const reaches = (from: Unit, to: Unit, seen = new Set<Unit>()): boolean =>
      from === to ||
      (!seen.has(from) &&
        !!seen.add(from) &&
        importsOf(from).some((next) => reaches(next, to, seen)));

    /** What to write for the service at `call`, and the import it needs, or why it cannot be. */
    const ownerAt = (
      unit: Unit,
      call: ts.Node,
      service: Service,
    ): { local: string; line?: string; after?: ts.Node } | string => {
      const id = service.node?.name as ts.Identifier | undefined;
      if (!id) return "its service is not a constant";
      if (service.unit === unit) {
        let scope: ts.Node = service.node!;
        while (!ts.isBlock(scope) && !ts.isSourceFile(scope))
          scope = scope.parent;
        if (service.node!.end > call.pos)
          return `it is declared before its service, ${id.text}: move it below`;
        return call.pos >= scope.pos && call.end <= scope.end
          ? { local: id.text }
          : `its service, ${id.text}, is not in reach here`;
      }
      const imported = named(unit, id.text).find(
        (node) => constOf(unit, node)?.node === service.node,
      );
      if (imported) return { local: id.text };
      // Blocks without a title read on from each other; one with a title is a file.
      if (unit.page && !(unit.module && service.unit.module))
        return { local: id.text };
      if (!isExported({ unit: service.unit, node: service.node! }))
        return `its service, ${id.text}, is not exported`;
      if (reaches(service.unit, unit))
        return `the file of its service, ${id.text}, imports this one, so ${id.text} would not exist yet`;
      if (named(unit, id.text).length)
        return `${id.text}, the name of its service, is something else here`;
      for (const statement of unit.ast.statements) {
        const bindings =
          ts.isImportDeclaration(statement) &&
          ts.isStringLiteral(statement.moduleSpecifier) &&
          moduleOf(unit, statement.moduleSpecifier.text) === service.unit &&
          !statement.importClause?.isTypeOnly &&
          statement.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings))
          return { local: id.text, after: bindings.elements.at(-1)! };
      }
      const path = relative(
        dirname(unit.module!),
        service.unit.module!.replace(/\.[cm]?tsx?$/, ""),
      );
      return {
        local: id.text,
        line: `import { ${id.text} } from "${path.startsWith(".") ? path : `./${path}`}";`,
      };
    };

    for (const ref of refs) {
      const kind = ATTACHED[ref.name];
      if (!kind) continue;
      const { unit } = ref;
      const call = callOf(ref);
      const fail = (reason: string) =>
        keep(ref, `${ref.name}: ${reason}. ${REMOVED[ref.name]}`);
      if (!call) {
        fail("it is not called here");
        continue;
      }
      if (call.typeArguments) {
        fail("it names its types, which service.listener reads from `on`");
        continue;
      }
      const places = listed.get(call) ?? [];
      const inline = places.find((place) => place.element === call);
      if (!places.length && !unit.page) {
        fail("no app that lists it was found");
        continue;
      }
      const served = places.map((place) => servedBy(place.unit, place.app));
      let owner = folderService(unit);
      if (!owner) {
        const only = new Set(
          served.map((list) => (list?.length === 1 ? list[0] : undefined)),
        );
        owner = only.size === 1 ? [...only][0] : undefined;
      }
      if (!owner && unit.page && !places.length) {
        const here = services.filter((service) => service.unit === unit);
        owner = here.length === 1 ? here[0] : undefined;
      }
      if (!owner) {
        fail("which service it belongs to is not certain");
        continue;
      }
      if (served.some((list) => list && !list.includes(owner!))) {
        fail(
          `an app that lists it does not serve ${(owner.node?.name as ts.Identifier)?.text}, the service of its folder`,
        );
        continue;
      }
      const without = refs.find((app) => {
        const [given] = callOf(app)?.arguments ?? [];
        if (
          !["brick", "App"].includes(app.name) ||
          isTest(app.unit.source.path) !== isTest(unit.source.path) ||
          app.unit.page !== unit.page ||
          !given ||
          !ts.isObjectLiteralExpression(given)
        )
          return false;
        return (
          servedBy(app.unit, given)?.includes(owner!) &&
          !places.some((place) => place.app === given)
        );
      });
      if (without && !isTest(unit.source.path)) {
        fail(
          `another app serves its service without it (${without.unit.source.path})`,
        );
        continue;
      }
      const at = ownerAt(unit, call, owner);
      if (typeof at === "string") {
        fail(at);
        continue;
      }
      if (at.line) unit.added.add(at.line);
      if (at.after && !unit.joined.has(at.local)) {
        unit.joined.add(at.local);
        const end = at.after.getEnd();
        unit.edits.push({ start: end, end, text: `, ${at.local}` });
      }
      settled.add(ref.node);
      replace(unit, ref.node, `${at.local}.${kind}`);
      count(`${kind}s moved onto a service`);
      for (const place of places) attached.add(place.element);
      if (inline) {
        let statement: ts.Node = call;
        while (
          !ts.isBlock(statement.parent) &&
          !ts.isSourceFile(statement.parent)
        )
          statement = statement.parent;
        const start = statement.getStart(unit.ast);
        unit.edits.push({
          start,
          end: start,
          text: () =>
            `${render(unit, call.getStart(unit.ast), call.getEnd())};\n`,
        });
      }
    }

    // What is left of each app's `events`.
    const apps = new Map<ts.ObjectLiteralExpression, typeof lists>();
    for (const list of lists)
      apps.set(list.app, [...(apps.get(list.app) ?? []), list]);
    for (const [app, own] of apps) {
      const { unit } = own[0]!;
      const events = property(app, "events") as ts.PropertyAssignment;
      const object = events.initializer as ts.ObjectLiteralExpression;
      const emptied = own.filter(({ array }) =>
        array.elements.every((element) => attached.has(element)),
      );
      if (emptied.length === object.properties.length) {
        removeItem(unit, app.properties, app.properties.indexOf(events));
      } else
        for (const { array } of own) {
          if (emptied.some((list) => list.array === array))
            removeItem(
              unit,
              object.properties,
              object.properties.indexOf(array.parent as ts.PropertyAssignment),
            );
          else if (array.elements.some((element) => attached.has(element)))
            replace(
              unit,
              array,
              () =>
                `[${array.elements
                  .filter((element) => !attached.has(element))
                  .map((element) =>
                    render(unit, element.getStart(unit.ast), element.getEnd()),
                  )
                  .join(", ")}]`,
            );
        }
    }
    // An import that only named the listener still has to run its file.
    for (const { unit, array } of lists) {
      const removed = array.elements.filter(
        (element): element is ts.Identifier =>
          attached.has(element) && ts.isIdentifier(element),
      );
      for (const statement of unit.ast.statements) {
        if (
          !removed.length ||
          !ts.isImportDeclaration(statement) ||
          !statement.importClause?.namedBindings ||
          !ts.isNamedImports(statement.importClause.namedBindings)
        )
          continue;
        const { elements } = statement.importClause.namedBindings;
        const unused = elements.filter((element) => {
          const uses = named(unit, element.name.text).filter(isUse);
          return uses.length > 0 && uses.every((use) => attached.has(use));
        });
        if (!unused.length) continue;
        if (unused.length < elements.length || statement.importClause.name) {
          for (const element of unused)
            removeItem(unit, elements, elements.indexOf(element));
          continue;
        }
        const from = statement.moduleSpecifier as ts.StringLiteral;
        // `brick gen` writes a file that imports every definition of the services folder.
        const generated =
          /\.(listener|schedule)(\.[cm]?[jt]s)?$/.test(from.text) &&
          unit.ast.statements.some(
            (other) =>
              ts.isImportDeclaration(other) &&
              /\/services\.gen(\.[cm]?[jt]s)?$/.test(
                (other.moduleSpecifier as ts.StringLiteral).text,
              ),
          );
        if (generated)
          unit.edits.push({
            start: statement.getStart(unit.ast),
            end: endOfLine(unit, statement.getEnd()),
            text: "",
          });
        else replace(unit, statement, `import ${from.getText(unit.ast)};`);
      }
    }
  }

  // ---- defineSecret

  if (passes.has("config")) {
    /** Whether an option that takes a `Config` is given `node`, alone or in a list. */
    const takesConfig = (node: ts.Node): boolean => {
      let parent = node.parent;
      if (ts.isArrayLiteralExpression(parent)) parent = parent.parent;
      if (
        !ts.isPropertyAssignment(parent) &&
        !ts.isShorthandPropertyAssignment(parent)
      )
        return false;
      const call = parent.parent.parent;
      const ref = refOfCall.get(call);
      return (
        !!ref &&
        (TAKES_CONFIG[ref.name]?.includes(
          (parent.name as ts.Identifier).text,
        ) ??
          false)
      );
    };
    const strip = (node: ts.Node) =>
      ts.isPropertyAccessExpression(node.parent) &&
      node.parent.expression === node &&
      node.parent.name.text === "require" &&
      ts.isCallExpression(node.parent.parent) &&
      node.parent.parent.expression === node.parent &&
      node.parent.parent.arguments.length === 0
        ? node.parent.parent
        : undefined;
    for (const ref of refs) {
      if (ref.name !== "defineSecret") continue;
      const { unit } = ref;
      const call = callOf(ref);
      const fail = (reason: string) => keep(ref, `defineSecret: ${reason}`);
      const [name] = call?.arguments ?? [];
      if (!call || !name || call.arguments.length !== 1) {
        fail("write it with Effect's Config by hand");
        continue;
      }
      let top: ts.Expression = call;
      let read: ts.Expression | undefined;
      let reason: string | undefined;
      let fallback: ts.StringLiteralLike | undefined;
      let number = false;
      let url = false;
      while (
        ts.isPropertyAccessExpression(top.parent) &&
        top.parent.expression === top &&
        ts.isCallExpression(top.parent.parent) &&
        top.parent.parent.expression === top.parent
      ) {
        const link = top.parent.name.text;
        const [argument] = top.parent.parent.arguments;
        if (link === "require") {
          read = top.parent.parent;
          break;
        }
        if (link === "default" && argument && ts.isStringLiteralLike(argument))
          fallback = argument;
        else if (
          link === "transform" &&
          argument &&
          ts.isIdentifier(argument) &&
          argument.text === "Number"
        )
          number = true;
        else if (link === "url") url = true;
        else
          reason ??= `.${link}(${link === "default" ? "a value that is not a string" : "..."}) has no direct form: write the check with Config.schema, or a conversion with Config.map`;
        top = top.parent.parent;
      }
      if (reason) {
        fail(reason);
        continue;
      }
      if (number && fallback && !Number.isFinite(Number(fallback.text))) {
        fail("its default is not a number");
        continue;
      }
      const declared =
        ts.isVariableDeclaration((read ?? top).parent) &&
        ((read ?? top).parent as ts.VariableDeclaration);
      const uses =
        declared && ts.isIdentifier(declared.name)
          ? usesOf({ unit, node: declared })
          : [];
      const given = (node: ts.Node) => takesConfig(strip(node) ?? node);
      // `const key = defineSecret("KEY").require()` is a string: only an option can take a Config for it.
      if (
        read &&
        !(declared
          ? uses.length > 0 && uses.every(({ node }) => given(node))
          : takesConfig(read))
      ) {
        fail(
          ".require() reads the value here, and a Config has none yet: list the Config in a service's `config` and read ctx.config, or yield* it in a layer",
        );
        continue;
      }
      const inOption =
        takesConfig(read ?? top) || uses.some(({ node }) => given(node));
      if (url && inOption)
        leave(
          unit,
          ref.node,
          "converted, but Brick takes the URL as text, so .url() no longer checks it when the app starts",
        );
      else if (url)
        leave(
          unit,
          ref.node,
          "converted, but the value is now a URL and no longer a string: use its .href where text is needed",
        );
      const config = importConfig(unit);
      if (!config) {
        fail("`Config` is already the name of something else in this file");
        continue;
      }
      settled.add(ref.node);
      const key = name.getText(unit.ast);
      const [kind, value] =
        url && !inOption
          ? ["URL", fallback && `new URL(${fallback.getText(unit.ast)})`]
          : number
            ? ["Finite", fallback && String(Number(fallback.text))]
            : fallback
              ? ["String", fallback.getText(unit.ast)]
              : ["Redacted", undefined];
      replace(
        unit,
        read ?? top,
        `${config}.${kind}(${key})${value === undefined ? "" : `.pipe(${config}.withDefault(${value}))`}`,
      );
      count("secrets turned into Config");
      for (const use of uses) {
        const whole = strip(use.node);
        if (whole && takesConfig(whole))
          use.unit.edits.push({
            start: use.node.getEnd(),
            end: whole.getEnd(),
            text: "",
          });
        else if (
          ts.isPropertyAccessExpression(use.node.parent) &&
          use.node.parent.expression === use.node
        )
          leave(
            use.unit,
            use.node,
            `${use.node.text} is a Config now, and has no .${use.node.parent.name.text}: list it in the service's \`config\` and read ctx.config, or yield* it in a layer`,
          );
      }
    }
  }

  function endOfLine(unit: Unit, at: number) {
    return unit.text[at] === "\n" ? at + 1 : at;
  }
  /** What the file calls Effect's `Config`, adding it to its imports; `undefined` when the name is taken. */
  function importConfig(unit: Unit): string | undefined {
    const lists = unit.ast.statements.flatMap((statement) => {
      if (
        !ts.isImportDeclaration(statement) ||
        (statement.moduleSpecifier as ts.StringLiteral).text !== "effect" ||
        statement.importClause?.isTypeOnly
      )
        return [];
      const bindings = statement.importClause?.namedBindings;
      return bindings && ts.isNamedImports(bindings) ? [bindings] : [];
    });
    const found = lists
      .flatMap((bindings) => [...bindings.elements])
      .find(
        (element) =>
          !element.isTypeOnly &&
          (element.propertyName ?? element.name).text === "Config",
      );
    if (found) return found.name.text;
    if (named(unit, "Config").some((id) => declarationOf(id))) return undefined;
    const first = lists.find((bindings) => bindings.elements.length);
    if (first) {
      const start = first.elements[0]!.getStart(unit.ast);
      if (
        !unit.edits.some((edit) => edit.start === start && edit.end === start)
      )
        unit.edits.push({ start, end: start, text: "Config, " });
      return "Config";
    }
    // A block of docs that shows no import does not start to.
    if (!unit.page || unit.ast.statements.some(ts.isImportDeclaration))
      unit.added.add('import { Config } from "effect";');
    return "Config";
  }

  // ---- Every other name

  for (const ref of refs) {
    const { unit, node, name } = ref;
    if (settled.has(node)) continue;
    if (REMOVED[name]) {
      const pass: Pass = ATTACHED[name]
        ? "parts"
        : /ecret|envSource/.test(name)
          ? "config"
          : "names";
      if (passes.has(pass)) leave(unit, node, `${name}: ${REMOVED[name]}`);
      unit.residual.add(name);
      continue;
    }
    if (!passes.has("names")) {
      if (ts.isIdentifier(node)) unit.residual.add(name);
      continue;
    }
    if (ts.isExportSpecifier(node.parent)) {
      leave(
        unit,
        node,
        `exports ${name} again${RENAMED[name] ? `, which is now ${RENAMED[name]}` : ""}: Brick's names are read from its namespace`,
      );
      unit.residual.add(name);
      continue;
    }
    if (name === "brick") {
      const [given] = callOf(ref)?.arguments ?? [];
      const secrets = property(given, "secrets");
      if (secrets)
        leave(
          unit,
          secrets,
          "brick({ secrets }) is gone: give the app a ConfigProvider in its `layer`",
        );
    }
    if (name === "definePlugin") {
      const secrets = property(callOf(ref)?.arguments[0], "secrets");
      if (secrets)
        leave(
          unit,
          secrets,
          "a plugin's `secrets` is now `config`, a record of Config, and its parts receive `config`: each value is read with yield*",
        );
    }
    const next = RENAMED[name] ?? name;
    const text = `${unit.namespace}.${next}`;
    if (!ts.isIdentifier(node) && next === name) continue;
    if (RENAMED[name]) count("names changed");
    unit.usesNamespace = true;
    replace(
      unit,
      node,
      ts.isShorthandPropertyAssignment(node.parent)
        ? `${node.getText(unit.ast)}: ${text}`
        : text,
    );
  }

  // ---- Imports, then the new texts

  for (const unit of units) {
    if (unit.clash) continue;
    const quote = /from\s+'/.test(unit.text) ? "'" : '"';
    const named = unit.imports.filter((entry) => entry.names.length);
    const namespace = unit.imports.find((entry) => entry.namespace);
    if (passes.has("names") && named.length) {
      const types = unit.imports.every(
        (entry) =>
          entry.typeOnly ||
          (entry.names.length > 0 &&
            entry.names.every((name) => name.typeOnly)),
      );
      let written = !!namespace;
      for (const entry of named) {
        const from = entry.node.moduleSpecifier.getText(unit.ast);
        const stay = entry.names.filter((name) =>
          unit.residual.has(name.imported),
        );
        const lines = [
          ...(written
            ? []
            : unit.usesNamespace ||
                // An import nobody uses was not ours to drop.
                entry.names.every(
                  ({ imported }) =>
                    !unit.refs.some(({ name }) => name === imported),
                )
              ? [`import ${types ? "type " : ""}* as Brick from ${from};`]
              : []),
          ...(stay.length
            ? [
                `import ${entry.typeOnly ? "type " : ""}{ ${stay.map((name) => name.text).join(", ")} } from ${from};`,
              ]
            : []),
        ];
        if (lines.length && lines[0]!.includes("* as Brick")) written = true;
        // Only what stays is imported here already.
        if (stay.length === entry.names.length && lines.length === 1) continue;
        if (lines.length) replace(unit, entry.node, lines.join("\n"));
        else
          unit.edits.push({
            start: entry.node.getStart(unit.ast),
            end: endOfLine(unit, entry.node.getEnd()),
            text: "",
          });
      }
    } else if (named.length)
      // The other passes end some uses: an import without any left goes.
      for (const entry of named) {
        const gone = entry.names.filter(
          (name) =>
            REMOVED[name.imported] &&
            unit.refs.some((ref) => ref.name === name.imported) &&
            !unit.residual.has(name.imported),
        );
        if (!gone.length) continue;
        const stay = entry.names.filter((name) => !gone.includes(name));
        if (stay.length)
          replace(
            unit,
            entry.node.importClause!.namedBindings as ts.NamedImports,
            `{ ${stay.map((name) => name.text).join(", ")} }`,
          );
        else
          unit.edits.push({
            start: entry.node.getStart(unit.ast),
            end: endOfLine(unit, entry.node.getEnd()),
            text: "",
          });
      }
    if (unit.added.size) {
      const lines = [...unit.added].map((line) =>
        quote === "'" ? line.replaceAll('"', "'") : line,
      );
      const last = unit.ast.statements.findLast(ts.isImportDeclaration);
      const removed =
        last &&
        unit.edits.find(
          (edit) =>
            edit.start === last.getStart(unit.ast) &&
            edit.end >= last.getEnd() &&
            edit.text === "",
        );
      if (removed) removed.text = `${lines.join("\n")}\n`;
      else {
        const at = last ? last.getEnd() : 0;
        unit.edits.push({
          start: at,
          end: at,
          text: last ? `\n${lines.join("\n")}` : `${lines.join("\n")}\n`,
        });
      }
    }
  }

  const changed = new Map<string, string>();
  for (const source of sources) {
    let text = "";
    let at = 0;
    for (const unit of units) {
      if (unit.source !== source || !unit.edits.length) continue;
      text += source.text.slice(at, unit.offset);
      text += render(unit, 0, unit.text.length);
      at = unit.offset + unit.text.length;
    }
    text += source.text.slice(at);
    if (text !== source.text) changed.set(source.path, text);
  }
  left.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  return { changed, converted, left };
}

const SKIPPED = /(^|\/)(node_modules|dist|\.git|_brick)\//;

/** The files under `paths` that the codemod reads. */
export function filesOf(paths: readonly string[]): string[] {
  const files = paths.flatMap((path) => {
    if (!existsSync(path)) throw new Error(`${path} does not exist`);
    if (!statSync(path).isDirectory()) return [path];
    return [...new Glob("**/*.{ts,tsx,mts,cts,md,mdx}").scanSync({ cwd: path })]
      .filter((file) => !SKIPPED.test(file) && !file.endsWith(".d.ts"))
      .map((file) => join(path, file));
  });
  return [...new Set(files.map((file) => resolve(file)))].sort();
}

if (import.meta.main) {
  const paths = process.argv.slice(2);
  if (!paths.length) {
    console.error(
      "Usage: bun scripts/codemod-brick-names.ts <file or folder>...",
    );
    process.exit(1);
  }
  const { changed, converted, left } = codemod(
    filesOf(paths).map((path) => ({ path, text: readFileSync(path, "utf8") })),
  );
  for (const [path, text] of changed) writeFileSync(path, text);
  const at = (path: string) => relative(process.cwd(), path) || basename(path);
  for (const { path, line, reason } of left)
    console.log(`${at(path)}:${line} ${reason}`);
  console.log(
    `\n${changed.size} files changed. ${left.length} places left to you.`,
  );
  for (const [what, times] of Object.entries(converted))
    console.log(`  ${times} ${what}`);
}
