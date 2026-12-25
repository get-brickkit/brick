import {
  defineRule,
  definitionOf,
  enclosingDefinition,
  enclosingFunction,
  fileInfo,
  getProperty,
  isFunction,
  isSchemaCall,
  schemaChain,
  coreName,
  importSources,
  memberCall,
  objectKeys,
  programOf,
  propertyName,
  resolveImport,
  stringValue,
  type Definition,
  type Node,
  type Rule,
  type RuleContext,
  WEB_DIR,
} from "../ast";
import { isControlEvent } from "@brickkit/core/client";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { MANIFEST_FILE } from "../../definitions";
import { coreCall } from "../../source-edit";
import { version } from "../../../package.json";

const MANIFEST_STEM = MANIFEST_FILE.replace(/\.ts$/, "");
/** This release's range, for the `brick` field example: `^0.12.0`. */
const BRICK_RANGE = `^${version.split(".").slice(0, 2).join(".")}.0`;

const rule = (
  description: string,
  create: Rule["create"],
  options?: { fixable?: "code"; schema?: unknown[] },
) => defineRule("problem", description, create, options);

/** Skip tests and generated files; local plugins are checked like app code. */
const skip = (context: RuleContext) => fileInfo(context).ignored;

/**
 * `source` with comments blanked and the inside of strings and templates replaced by `_`, the same length,
 * so brackets and keys found in it are code.
 * shortcut: regex literals and `${}` code inside a template are not read; upgrade if a service definition holds one.
 */
function mask(source: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  let out = "";
  for (let at = 0; at < source.length;) {
    const ch = source[at]!;
    if (source.startsWith("//", at)) {
      const end = source.indexOf("\n", at);
      const stop = end === -1 ? source.length : end;
      out += blank(source.slice(at, stop));
      at = stop;
    } else if (source.startsWith("/*", at)) {
      const end = source.indexOf("*/", at + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += blank(source.slice(at, stop));
      at = stop;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let stop = at + 1;
      while (stop < source.length && source[stop] !== ch)
        stop += source[stop] === "\\" ? 2 : 1;
      stop = Math.min(stop + 1, source.length);
      out +=
        ch +
        blank(source.slice(at + 1, stop - 1)).replace(/\n| /g, "_") +
        (stop - at > 1 ? ch : "");
      at = stop;
    } else {
      out += ch;
      at++;
    }
  }
  return out.slice(0, source.length);
}

/** The index of the bracket that closes the one at `open`, in masked text. */
function closing(text: string, open: number): number | undefined {
  let depth = 0;
  for (let at = open; at < text.length; at++) {
    if ("([{".includes(text[at]!)) depth++;
    else if (")]}".includes(text[at]!) && --depth === 0) return at;
  }
  return undefined;
}

/** The comma-separated parts between `from` and `to` (exclusive), as trimmed `[start, end)` ranges; empty parts are dropped. */
function parts(text: string, from: number, to: number): [number, number][] {
  const found: [number, number][] = [];
  let depth = 0;
  let start = from;
  for (let at = from; at <= to; at++) {
    const ch = at === to ? "," : text[at]!;
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (ch === "," && depth === 0) {
      const slice = text.slice(start, at);
      const lead = slice.length - slice.trimStart().length;
      const trimmed = slice.trim();
      if (trimmed) found.push([start + lead, start + lead + trimmed.length]);
      start = at + 1;
    }
  }
  return found;
}

/**
 * Whether the config of the `Brick.Service(` call that `source` assigns to `owner` sets middleware that
 * is not empty: `undefined` when the config cannot be read to the end (a variable, a call, a spread).
 * The result itself is `undefined` when `source` holds no such definition.
 */
function serviceMiddleware(
  source: string,
  owner: string,
): { middleware: boolean | undefined } | undefined {
  const text = mask(source);
  const start = new RegExp(
    `(?:const|let|var)\\s+${owner}\\b[^=]*=\\s*${coreCall(source, "Service")}\\s*\\(`,
  ).exec(text);
  if (!start) return undefined;
  const open = start.index + start[0].length - 1;
  const close = closing(text, open);
  if (close === undefined) return { middleware: undefined };
  const config = parts(text, open + 1, close)[1];
  if (!config) return { middleware: false };
  const [from, to] = config;
  if (text[from] !== "{" || closing(text, from) !== to - 1)
    return { middleware: undefined };
  let middleware: boolean | undefined = false;
  for (const [begin, end] of parts(text, from + 1, to - 1)) {
    const key = /^(?:[A-Za-z_$][\w$]*|(["'])_*\1)/.exec(text.slice(begin, end));
    if (!key) return { middleware: undefined }; // a spread or a computed key
    const name = source
      .slice(begin, begin + key[0].length)
      .replace(/["']/g, "");
    if (name !== "middleware") continue;
    const colon = /^\s*:\s*/.exec(text.slice(begin + key[0].length, end));
    if (!colon) return { middleware: undefined }; // shorthand or a method
    const value = text
      .slice(begin + key[0].length + colon[0].length, end)
      .trim();
    if (value === "undefined" || value === "null") middleware = false;
    else if (value.startsWith("[") && closing(value, 0) === value.length - 1) {
      const elements = parts(value, 1, value.length - 1);
      middleware = elements.length === 0 ? false : undefined;
      for (const [x] of elements)
        if (!value.startsWith("...", x)) middleware = true;
    } else middleware = undefined;
  }
  return { middleware };
}

/**
 * Whether the service an action attaches to is defined with middleware: read from this file, or from
 * the relative module that exports it. `undefined` when the definition cannot be found or read.
 */
function serviceHasMiddleware(
  context: RuleContext,
  node: Node,
  owner: string | undefined,
): boolean | undefined {
  if (!owner) return undefined;
  const local = serviceMiddleware(context.sourceCode.getText(), owner);
  if (local) return local.middleware;
  const from = importSources(programOf(node)).get(owner);
  if (!from?.startsWith(".")) return undefined;
  const base = resolve(dirname(context.filename), from);
  for (const path of [`${base}.ts`, `${base}/index.ts`, base]) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const found = serviceMiddleware(text, owner);
    if (found) return found.middleware;
  }
  return undefined;
}

const HANDLERS: Definition["kind"][] = ["action", "command", "tool"];
/** What outside callers reach, a client or a provider (a webhook): described in OpenAPI, MCP and the dashboard. */
const OUTSIDE_ENDPOINTS: Definition["kind"][] = [
  ...HANDLERS,
  "socket",
  "webhook",
];
/** What runs with a request or delivery context. */
const CTX_KINDS: Definition["kind"][] = [
  ...OUTSIDE_ENDPOINTS,
  "crud",
  "listener",
];

function isEmit(node: Node): "emitEvent" | "emit" | undefined {
  const call = memberCall(node);
  if (!call) return undefined;
  if (coreName(node.callee) === "emitEvent") return "emitEvent";
  if (call.property === "emit" && call.object && node.arguments.length >= 3)
    return "emit";
  return undefined;
}

const WRITE_METHODS = new Set(["insert", "update", "delete"]);
const WRITE_CALL = new RegExp(`\\.(${[...WRITE_METHODS].join("|")})\\s*\\(`);

// Verbs an action name may start with (getUser, archive, importCsv); an app adds its own with `lint.verbs`.
// Words mostly used as nouns (order, record, view) stay out, so `orderSummary` is reported.
const VERBS = new Set(
  `get list find search query count read load fetch check validate verify preview render export download
create add insert import upload register invite book place submit send post publish issue open start schedule
update set edit change rename move copy clone merge assign attach link mark toggle enable disable approve reject
accept confirm complete cancel close finish stop end archive restore refund pay charge ship track sync refresh
reset delete remove detach unlink clear purge run process handle compute calculate generate build apply sign
login logout subscribe unsubscribe notify ping upsert transfer resend retry lock unlock save write report
acknowledge activate adjust allocate allow analyse analyze answer append ask authenticate authorize backfill
ban block browse capture claim classify collect compare compose configure connect convert crawl deactivate
decline decrypt deliver deny deploy describe detect discard disconnect dismiss duplicate encrypt enqueue
enrich enroll ensure escalate estimate evaluate exchange execute expire extend extract favorite follow forward
freeze grant hide identify impersonate ingest inspect install invoke join kick launch leave migrate mute
normalize parse pause pin poll populate predict prepare prune pull push put rate reactivate reassign rebuild
recalculate receive reconcile reconnect redeem redo reindex release reload remind renew reopen reorder replace
reply reschedule resolve respond restart resume revalidate revert revoke rollback rotate sanitize scan select
share show simulate skip snooze sort split suggest summarize suspend swap switch terminate translate trigger
unarchive unassign unblock undo unfollow unfreeze uninstall unmute unpin unpublish unshare void warm watch
withdraw`.split(/\s+/),
);
const IRREGULAR_PAST = new Set(
  `sent paid built made sold bought won lost begun done held kept left met read run set shut spent taken given
written chosen frozen broken spoken stolen hidden driven fallen forgotten known shown thrown drawn grown seen
put cut hit quit split spread cast cost let upset rebuilt resent undone withdrawn`.split(
    /\s+/,
  ),
);
/** Brick.Plugin's parts that run while the plugin installs. */
const SETUP_PARTS = ["app", "service", "resource", "tables"];
const CONNECTION_CLASS = /(Client|Pool|Redis|Connection|Socket)$/;
const CONNECTION_CALL = /^(connect|createClient|createPool|createConnection)$/;
const isPastTense = (word: string) =>
  word.endsWith("ed") || IRREGULAR_PAST.has(word);
const lastWord = (name: string) =>
  (name.match(/[A-Z]?[a-z0-9]+$/)?.[0] ?? name).toLowerCase();
const firstWord = (name: string) => name.match(/^[a-z0-9]+/)?.[0] ?? "";
const ROOM = /^[a-z][a-zA-Z0-9_-]*:./;

export const checkRules: Record<string, Rule> = {
  "no-server-in-client": rule(
    "Browser code imports only @brickkit/core/client and the generated contract.",
    (context) => {
      const info = fileInfo(context);
      if (!info.rel.startsWith(`${WEB_DIR}/`)) return {};
      const { generated } = info.settings;
      const check = (node: Node, source: unknown) => {
        if (typeof source !== "string") return;
        let allowed: boolean;
        if (source.startsWith(".")) {
          const path = resolveImport(info, context, source)!;
          allowed =
            path.startsWith(`${WEB_DIR}/`) ||
            (path.startsWith(`${generated}/`) &&
              !path.endsWith(MANIFEST_STEM) &&
              !path.endsWith(MANIFEST_FILE));
        } else
          allowed =
            !/^(@brickkit\/|bun:|node:)/.test(source) ||
            source === "@brickkit/core/client" ||
            source === "@brickkit/core/tanstack-query";
        if (!allowed)
          context.report({
            node,
            message: `Browser code imports only @brickkit/core/client and the generated contract, not "${source}".`,
          });
      };
      return {
        ImportDeclaration: (node) => {
          if (node.importKind !== "type") check(node.source, node.source.value);
        },
        ExportNamedDeclaration: (node) =>
          node.source && check(node.source, node.source.value),
        ExportAllDeclaration: (node) => check(node.source, node.source.value),
        ImportExpression: (node) =>
          check(node.source, stringValue(node.source)),
      };
    },
  ),

  "no-global-context": rule(
    "No module-level mutable singletons for dependencies (the setOrdersContext pattern); provide them as a Layer.",
    (context) => {
      if (skip(context)) return {};
      const mutable = new Set<string>();
      const reported = new Set<string>();
      return {
        Program(program: Node) {
          for (let statement of program.body) {
            if (statement.type === "ExportNamedDeclaration")
              statement = statement.declaration;
            if (
              statement?.type === "VariableDeclaration" &&
              statement.kind !== "const"
            )
              for (const declarator of statement.declarations)
                if (declarator.id.type === "Identifier")
                  mutable.add(declarator.id.name);
          }
        },
        AssignmentExpression(node: Node) {
          const name =
            node.left.type === "Identifier" ? node.left.name : undefined;
          if (!name || !mutable.has(name) || reported.has(name)) return;
          if (!enclosingFunction(node)) return;
          reported.add(name);
          context.report({
            node,
            message: `Module-level "${name}" is set from a function, a global context. Provide it as a Layer (a Context.Service) and read it with yield* in the handler.`,
          });
        },
      };
    },
  ),

  "no-env-outside-secrets": rule(
    "process.env and Bun.env are read only in secrets.ts and config files; other code reads Effect's Config.",
    (context) => {
      const info = fileInfo(context);
      if (
        info.ignored ||
        /(^|\.)secrets\.[cm]?[jt]s$/.test(info.base) ||
        /\.config\.[cm]?[jt]s$/.test(info.base)
      )
        return {};
      return {
        MemberExpression(node: Node) {
          const object = node.object;
          const property = node.computed ? undefined : node.property.name;
          const env =
            (object.type === "Identifier" &&
              (object.name === "process" || object.name === "Bun") &&
              property === "env") ||
            (object.type === "MetaProperty" && property === "env");
          if (env)
            context.report({
              node,
              message:
                "Read configuration with Effect's Config, such as Config.Redacted(\"STRIPE_KEY\") in the service's `config`, not from the environment directly.",
            });
        },
      };
    },
  ),

  "action-schemas": rule(
    "Every action, command and tool declares input and output.",
    (context) => {
      if (skip(context)) return {};
      return {
        CallExpression(node: Node) {
          const definition = definitionOf(node);
          if (!definition || !HANDLERS.includes(definition.kind)) return;
          const missing = ["input", "output"].filter(
            (key) => !getProperty(definition.config, key),
          );
          if (missing.length)
            context.report({
              node: definition.nameNode ?? node,
              message: `${definition.kind} ${definition.name ? `"${definition.name}" ` : ""}declares no ${missing.join(" or ")}.`,
            });
        },
      };
    },
  ),

  "path-params-in-input": rule(
    "Each :param in path is a field of input.",
    (context) => {
      if (skip(context)) return {};
      return {
        CallExpression(node: Node) {
          const definition = definitionOf(node);
          if (!definition || !HANDLERS.includes(definition.kind)) return;
          const pathNode = getProperty(definition.config, "path")?.value;
          const path = stringValue(pathNode);
          if (!path) return;
          const input = getProperty(definition.config, "input")?.value;
          const fields = isSchemaCall(input, "Struct")
            ? objectKeys(schemaChain(input)!.call.arguments[0])
            : input
              ? undefined // a schema built elsewhere: fields unknown
              : [];
          if (!fields) return;
          const record = getProperty(definition.config, "record")?.value?.value;
          for (const [, param] of path.matchAll(/:([A-Za-z_$][\w$]*)/g))
            if (
              !fields.includes(param!) &&
              !(record === true && param === "id")
            )
              context.report({
                node: pathNode,
                message: `Path parameter :${param} is not a field of input.`,
              });
        },
      };
    },
  ),

  "get-is-read-only": rule(
    "GET actions don't insert, update, delete or emit.",
    (context) => {
      if (skip(context)) return {};
      return {
        CallExpression(node: Node) {
          const call = memberCall(node);
          if (!call) return;
          // A write on the database or a transaction, not Map.delete and the like.
          const write =
            node.callee.type === "MemberExpression" &&
            WRITE_METHODS.has(call.property) &&
            /\b(db|tx)\b/.test(context.sourceCode.getText(node.callee.object));
          if (!write && !isEmit(node)) return;
          const definition = enclosingDefinition(node, HANDLERS);
          const method = stringValue(
            getProperty(definition?.config, "method")?.value,
          );
          if (method === "GET")
            context.report({
              node,
              message: `A GET ${definition!.kind} only reads; ${call.property}() writes. Use POST.`,
            });
        },
      };
    },
  ),

  "idempotent-listener": rule(
    "Listener writes are keyed by deliveryId or use onConflictDoNothing, because delivery is at least once.",
    (context) => {
      if (skip(context)) return {};
      return {
        CallExpression(node: Node) {
          const definition = definitionOf(node);
          if (definition?.kind !== "listener") return;
          const text = context.sourceCode.getText(definition.config);
          if (
            WRITE_CALL.test(text) &&
            !/deliveryId|onConflictDo(Nothing|Update)/.test(text)
          )
            context.report({
              node: definition.nameNode ?? node,
              message:
                "This listener writes without deliveryId or onConflictDoNothing; a redelivered event would write twice.",
            });
        },
      };
    },
  ),

  "socket-schemas": rule(
    "Socket schemas have no format or transforms, and event names don't start with $.",
    (context) => {
      if (skip(context)) return {};
      return {
        CallExpression(node: Node) {
          const definition = definitionOf(node);
          if (definition?.kind !== "socket") return;
          for (const key of ["input", "output"]) {
            const schemas = getProperty(definition.config, key)?.value;
            if (schemas?.type !== "ObjectExpression") continue;
            for (const property of schemas.properties) {
              const name = propertyName(property);
              if (name !== undefined && isControlEvent(name))
                context.report({
                  node: property.key,
                  message: `Socket ${key} event "${name}" starts with $, which is reserved for control messages.`,
                });
              // shortcut: a text search; a schema imported from another file is not checked.
              const text = context.sourceCode.getText(property.value);
              if (/\bformat\s*:|\b(Transform|Decode|Encode)\s*\(/.test(text))
                context.report({
                  node: property.value,
                  message: `Socket ${key} "${name}" uses a format or transform, which sockets cannot check.`,
                });
            }
          }
        },
      };
    },
  ),

  "no-floating-calls": rule(
    "Effects from service calls and emitEvent are yield*ed or returned.",
    (context) => {
      if (skip(context)) return {};
      const proxies = new Set<string>();
      const candidates: Node[] = [];
      return {
        VariableDeclarator(node: Node) {
          const call = memberCall(node.init);
          if (node.id.type === "Identifier" && call?.property === "useService")
            proxies.add(node.id.name);
        },
        ExpressionStatement(node: Node) {
          if (node.expression.type === "CallExpression")
            candidates.push(node.expression);
        },
        "Program:exit"() {
          for (const call of candidates) {
            const target = memberCall(call);
            const floating =
              coreName(call.callee) === "emitEvent" ||
              (target?.object !== undefined && proxies.has(target.object));
            if (!floating) continue;
            const fn = enclosingFunction(call);
            context.report({
              node: call,
              message: `This Effect never runs: yield* it, or return it.`,
              fix: fn?.generator
                ? (fixer) => fixer.insertTextBefore(call, "yield* ")
                : undefined,
            });
          }
        },
      };
    },
    { fixable: "code" },
  ),

  "explicit-access": rule(
    "Every record action, command and `crud()` sets `access`, and an action says how it is protected; nothing is public by omission.",
    (context) => {
      if (skip(context)) return {};
      return {
        CallExpression(node: Node) {
          const definition = definitionOf(node);
          if (!definition) return;
          // Record actions and commands load a row, so they always need access.
          const record =
            definition.kind === "command" ||
            (definition.kind === "action" &&
              getProperty(definition.config, "record")?.value?.value === true);
          if (record && !getProperty(definition.config, "access"))
            context.report({
              node: definition.nameNode ?? node,
              message: `Set access on this ${definition.kind === "command" ? "command" : "record action"}: access: { scope } or "public"; it decides which rows it can load.`,
            });
          // A plain action in a service with no middleware is open to anyone unless it has a
          // guard, is for the dashboard, or says `public: true`. A service we cannot read is not flagged.
          if (
            definition.kind === "action" &&
            !record &&
            objectKeys(definition.config) !== undefined &&
            !getProperty(definition.config, "access") &&
            !getProperty(definition.config, "guard") &&
            getProperty(definition.config, "dashboard")?.value?.value !==
              true &&
            getProperty(definition.config, "public")?.value?.value !== true &&
            serviceHasMiddleware(context, node, definition.owner) === false
          )
            context.report({
              node: definition.nameNode ?? node,
              message:
                "Anyone can call this action: its service has no middleware. Add middleware to the service, a guard here, or public: true to say it is open.",
            });
          if (
            definition.kind === "crud" &&
            !getProperty(definition.config, "access")
          )
            context.report({
              node,
              message:
                'Set access on this CRUD resource ({ guard, scope } or "public").',
            });
        },
      };
    },
  ),

  "public-rate-limit": rule(
    "Public actions, commands and tools declare rateLimit.",
    (context) => {
      if (skip(context)) return {};
      return {
        CallExpression(node: Node) {
          const definition = definitionOf(node);
          if (!definition || !HANDLERS.includes(definition.kind)) return;
          if (objectKeys(definition.config) === undefined) return;
          // `public: true` skips the middleware; otherwise a guard, the dashboard or a
          // middleware on the service protects it. A service we cannot read is not flagged.
          const explicitlyPublic =
            getProperty(definition.config, "public")?.value?.value === true;
          const isPublic =
            explicitlyPublic ||
            (!getProperty(definition.config, "guard") &&
              getProperty(definition.config, "dashboard")?.value?.value !==
                true &&
              serviceHasMiddleware(context, node, definition.owner) === false);
          const limit = getProperty(definition.config, "rateLimit")?.value;
          const limited =
            limit &&
            !(limit.type === "ArrayExpression" && limit.elements.length === 0);
          if (isPublic && !limited)
            context.report({
              node: definition.nameNode ?? node,
              message: `Anyone can call this ${definition.kind} as often as they like; add rateLimit: { per: "ip", max, windowMs }, or guard.`,
            });
        },
      };
    },
  ),

  "socket-guard": rule(
    "Sockets declare join, and guard unless the service's middleware authenticates them.",
    (context) => {
      if (skip(context)) return {};
      return {
        CallExpression(node: Node) {
          const definition = definitionOf(node);
          if (definition?.kind !== "socket") return;
          // The service's middleware runs before `guard` and refuses unauthenticated sockets,
          // unless `public: true` skips it. As in public-rate-limit, only a service we can read counts.
          // Only an absent `public` or a literal `false` leaves it in force: `public: isOpen` or a spread may not.
          const open = getProperty(definition.config, "public");
          const authenticated =
            objectKeys(definition.config) !== undefined &&
            (!open || open.value?.value === false) &&
            serviceHasMiddleware(context, node, definition.owner) === true;
          const missing = ["guard", "join"].filter(
            (key) =>
              !getProperty(definition.config, key) &&
              !(key === "guard" && authenticated),
          );
          if (missing.length)
            context.report({
              node: definition.nameNode ?? node,
              message: `Socket declares no ${missing.join(" or ")}; add ${missing.length > 1 ? "them" : "it"}${missing.includes("guard") ? " (or give the service middleware)" : ""}.`,
            });
        },
      };
    },
  ),

  "no-wildcard-origins": rule(
    'No "*" in allowedOrigins or trustedOrigins.',
    (context) => {
      if (skip(context)) return {};
      return {
        Property(node: Node) {
          const name = propertyName(node);
          if (name !== "allowedOrigins" && name !== "trustedOrigins") return;
          const values =
            node.value.type === "ArrayExpression"
              ? node.value.elements
              : [node.value];
          for (const value of values)
            if (stringValue(value) === "*")
              context.report({
                node: value,
                message: `"*" in ${name} lets any site in; list the origins.`,
              });
        },
      };
    },
  ),

  "description-required": rule(
    "Actions, commands, tools, sockets and events have a description, which feeds OpenAPI, MCP and the dashboard.",
    (context) => {
      if (skip(context)) return {};
      return {
        CallExpression(node: Node) {
          const definition = definitionOf(node);
          if (!definition) return;
          if (
            OUTSIDE_ENDPOINTS.includes(definition.kind) &&
            !getProperty(definition.config, "description")
          )
            context.report({
              node: definition.nameNode ?? node,
              message: `Describe this ${definition.kind}: the description feeds OpenAPI, MCP and the dashboard.`,
            });
          const events =
            definition.kind === "service" || definition.kind === "plugin"
              ? getProperty(definition.config, "events")?.value
              : undefined;
          for (const event of events?.properties ?? []) {
            const schema = event.value;
            const chain = schemaChain(schema);
            if (!chain) continue;
            const described = chain.annotations.some((argument: Node) =>
              getProperty(argument, "description"),
            );
            if (!described)
              context.report({
                node: event.key,
                message: `Describe event "${propertyName(event)}" with { description } on its schema.`,
              });
          }
        },
      };
    },
  ),

  naming: rule(
    "Actions are camelCase verbs (getUser), events are service.pastTense (orders.shipped), and rooms are prefix:value.",
    (context) => {
      const { ignored, settings } = fileInfo(context);
      if (ignored) return {};
      const checkRoom = (node: Node) => {
        const text =
          node?.type === "TemplateLiteral"
            ? node.quasis[0].value.cooked + (node.expressions.length ? "x" : "")
            : stringValue(node);
        if (text !== undefined && !ROOM.test(text))
          context.report({
            node,
            message: `Room "${text}" should be prefix:value, such as doc:42 or user:7.`,
          });
      };
      return {
        CallExpression(node: Node) {
          const definition = definitionOf(node);
          if (
            (definition?.kind === "action" || definition?.kind === "command") &&
            definition.name
          ) {
            const name = definition.name;
            const word = firstWord(name);
            const camelCase = /^[a-z][a-zA-Z0-9]*$/.test(name);
            if (
              !camelCase ||
              !(VERBS.has(word) || settings.verbs?.includes(word))
            )
              context.report({
                node: definition.nameNode,
                message: camelCase
                  ? `${definition.kind} "${name}" starts with "${word}", which is not in Brick's list of verbs. Start with one, such as getUser or archive, or add the word to lint.verbs in brick.config.ts.`
                  : `${definition.kind} "${name}" should be a camelCase verb, such as getUser or archive.`,
              });
          }
          if (definition?.kind === "service") {
            const events = getProperty(definition.config, "events")?.value;
            for (const name of objectKeys(events) ?? [])
              if (
                !/^[a-z][a-zA-Z0-9]*$/.test(name) ||
                !isPastTense(lastWord(name))
              )
                context.report({
                  node: getProperty(events, name).key,
                  message: `Event "${name}" should be camelCase past tense, such as shipped or itemAdded.`,
                });
          }
          if (definition?.kind === "socket") {
            const rooms = getProperty(definition.config, "rooms")?.value;
            const list = isFunction(rooms) ? rooms.body : rooms;
            if (list?.type === "ArrayExpression")
              for (const element of list.elements) checkRoom(element);
          }
          const kind = isEmit(node);
          if (kind === "emitEvent") {
            const name = stringValue(node.arguments[0]);
            if (
              name !== undefined &&
              (!/^[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/.test(name) ||
                !isPastTense(lastWord(name)))
            )
              context.report({
                node: node.arguments[0],
                message: `Event "${name}" should be service.pastTense, such as orders.shipped.`,
              });
          }
          if (kind === "emit") {
            const room = node.arguments[0];
            if (room.type === "ArrayExpression")
              room.elements.forEach(checkRoom);
            else checkRoom(room);
          }
        },
      };
    },
  ),

  "no-console": rule(
    "Handlers log through Effect.log, so lines carry the request and trace ids.",
    (context) => {
      if (skip(context)) return {};
      return {
        CallExpression(node: Node) {
          if (memberCall(node)?.object !== "console") return;
          if (!enclosingDefinition(node, CTX_KINDS)) return;
          context.report({
            node,
            message:
              "Log through Effect.log, so the line carries the request and trace ids.",
          });
        },
      };
    },
  ),

  "plugin-manifest": rule(
    'Brick.Plugin has a scoped name, a brick range and declared options with descriptions; its setup functions are synchronous and open no connections outside on("start").',
    (context) => {
      if (skip(context)) return {};
      const connection = (node: Node) => {
        const opens =
          node.type === "NewExpression"
            ? node.callee.type === "Identifier" &&
              CONNECTION_CLASS.test(node.callee.name)
            : CONNECTION_CALL.test(memberCall(node)?.property ?? "");
        if (!opens) return;
        // Inside on("start", ...) is the place; inside a setup part is not.
        for (let current = node.parent; current; current = current.parent) {
          const call = memberCall(current);
          if (
            call?.property === "on" &&
            stringValue(current.arguments[0]) === "start"
          )
            return;
          if (
            current.type === "Property" &&
            SETUP_PARTS.includes(propertyName(current) ?? "") &&
            definitionOf(current.parent?.parent)?.kind === "plugin"
          )
            return context.report({
              node,
              message:
                'Open connections in on("start") (and close them in on("stop")), not while the plugin installs.',
            });
        }
      };
      return {
        NewExpression: connection,
        CallExpression(node: Node) {
          connection(node);
          const definition = definitionOf(node);
          if (definition?.kind !== "plugin") return;
          const config = definition.config;
          if (!definition.name || !/^@[^/\s]+\/[^/\s]+$/.test(definition.name))
            context.report({
              node: definition.nameNode ?? node,
              message:
                'Give the plugin a scoped package name, such as "@acme/brick-comments".',
            });
          if (!stringValue(getProperty(config, "brick")?.value))
            context.report({
              node: node.callee,
              message: `Declare the Brick versions this plugin supports: brick: "${BRICK_RANGE}".`,
            });
          const options = getProperty(config, "options")?.value;
          if (!options)
            context.report({
              node: node.callee,
              message:
                "Declare the plugin's options as a schema (options: Schema.Struct({ ... })).",
            });
          else if (
            isSchemaCall(options, "Struct") &&
            schemaChain(options)!.call.arguments[0]?.type === "ObjectExpression"
          )
            for (const option of schemaChain(options)!.call.arguments[0]
              .properties) {
              const chain = schemaChain(option.value);
              const described = chain?.annotations.some((annotation: Node) =>
                getProperty(annotation, "description"),
              );
              if (!described)
                context.report({
                  node: option,
                  message: `Describe option "${propertyName(option) ?? "?"}": add .annotate({ description: "..." }) to its schema.`,
                });
            }
          for (const key of ["setup", ...SETUP_PARTS]) {
            const setup = getProperty(config, key)?.value;
            if (isFunction(setup) && setup.async)
              context.report({
                node: setup,
                message: `${key} must be synchronous; open connections in on("start").`,
              });
          }
        },
      };
    },
  ),
};
