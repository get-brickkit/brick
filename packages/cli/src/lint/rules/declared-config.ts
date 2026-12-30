import {
  coreName,
  definitionOf,
  defineRule,
  isFunction,
  propertyName,
  stringValue,
  type Node,
  type Rule,
} from "../ast";

/** Where each constructor of `Config` takes the name of its variable. */
const NAME_AT: Record<string, number> = {
  String: 0,
  NonEmptyString: 0,
  Number: 0,
  Finite: 0,
  Int: 0,
  Boolean: 0,
  Duration: 0,
  ByteSize: 0,
  Port: 0,
  LogLevel: 0,
  Redacted: 0,
  URL: 0,
  Date: 0,
  Literal: 1,
  Literals: 1,
  schema: 1,
};

/** The functions of Effect that need what they are given to succeed. Any other may recover from a missing value, or never run it. */
const NEEDS: Record<string, Set<string>> = {
  Config: new Set(["all", "map", "unwrap"]),
  Effect: new Set(
    `all andThen as asVoid fn fnUntraced flatMap gen map orDie provide provideService scoped suspend tap withSpan zip`.split(
      " ",
    ),
  ),
  Layer: new Set(
    `effect effectDiscard fresh merge mergeAll orDie provide provideMerge unwrap`.split(
      " ",
    ),
  ),
};

/** Options of Brick that hold a part of the app, and not a setting that Brick reads. */
const PARTS = new Set(["layer", "services", "plugins", "middleware"]);

/** Whether a call is of a function that a package of Brick beside core exports, such as `durable(run)` or `stripeSignature({ secret })`. */
const ofPackage = (callee: Node) =>
  ["files", "schedules", "webhooks", "workflows"].some((name) =>
    coreName(callee, `@brickkit/${name}`),
  );

/** What may never run although the code around it does. */
const MAYBE = new Set([
  "ConditionalExpression",
  "LogicalExpression",
  "IfStatement",
  "SwitchStatement",
  "SwitchCase",
  "TryStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
  "ChainExpression",
  "AssignmentPattern",
]);
/** A `return` other than one that refuses the call, such as `return yield* new Unauthorized()`. */
const LEAVES = /\breturn\b(?!\s+yield\s*\*\s*(new\b|[\w$.]+\.fail\b))/;

/**
 * Reports the name of each variable that the app needs and gives Brick no
 * `Config` of. `brick lint` runs it on the bundled app, where every file is in
 * one scope, with the names Brick checks in the settings; in an editor it does
 * nothing. It follows a `Config` from its constructor to `Brick.App`, and stays
 * quiet at anything it does not know.
 */
export const declaredConfig: Rule = defineRule(
  "problem",
  "Every Config the app needs is in the `config` of the app, a service or a plugin, or in an option of Brick, so the app checks it at startup.",
  (context) => {
    const listed = context.settings?.brick?.listedConfig;
    const scopes = context.sourceCode.scopeManager;
    if (!listed || !scopes) return {};
    /** Local name to module of Effect: `Layer2` to `Layer`. */
    const modules = new Map<string, string>();

    /** `["Effect", "gen"]` for `Effect.gen`, and for the call or the curried call of it. */
    const effectFunction = (node: Node): [string, string] | undefined => {
      let callee = node;
      while (callee?.type === "CallExpression") callee = callee.callee;
      if (callee?.type !== "MemberExpression" || callee.computed)
        return undefined;
      const module = modules.get(callee.object.name);
      return module ? [module, callee.property.name] : undefined;
    };
    const needs = (node: Node) => {
      const [module, name] = effectFunction(node) ?? [];
      return !!module && !!NEEDS[module]?.has(name!);
    };

    const variableOf = (identifier: Node) => {
      for (let node = identifier; node; node = node.parent) {
        const variable = scopes.acquire(node, true)?.set.get(identifier.name);
        if (variable) return variable;
      }
      return undefined;
    };

    const declaredBy = (declaration: Node) =>
      scopes.getDeclaredVariables(declaration)[0];

    /** Whether the service or the resource `identifier` names is in the app. */
    const inApp = (identifier: Node, seen: Set<Node>): boolean => {
      const variable = variableOf(identifier);
      const owner = definitionOf(variable?.defs[0]?.node.init)?.ownerNode;
      return owner
        ? inApp(owner, seen)
        : !!variable && usedByApp(variable, seen);
    };

    /** Whether the app surely needs what `variable` holds, or its member `key` when it `mustSelect` one. */
    const usedByApp = (
      variable: Node,
      seen: Set<Node>,
      key?: string,
      ran = false,
      mustSelect = false,
    ): boolean => {
      const { references } = variable;
      if (
        seen.has(variable) ||
        references.filter((reference: Node) => reference.isWrite()).length > 1
      )
        return false;
      const within = new Set(seen).add(variable);
      return references.some(
        (reference: Node) =>
          reference.isRead() &&
          (!mustSelect ||
            reference.identifier.parent.type === "MemberExpression") &&
          needed(reference.identifier, within, key, ran),
      );
    };

    /**
     * Whether the app surely needs `start` to succeed. `key` is the property of
     * an object that holds it, and `ran` says that a function of the app reads it.
     */
    function needed(
      start: Node,
      seen: Set<Node>,
      key?: string,
      ran = false,
    ): boolean {
      let node = start;
      for (;;) {
        const parent = node.parent;
        switch (parent?.type) {
          case "YieldExpression":
          case "ReturnStatement": {
            if (parent.type === "YieldExpression" && !parent.delegate)
              return false;
            const fn = runsWith(parent);
            if (!isFunction(fn)) return false;
            node = fn;
            ran = true;
            if (parent.type === "YieldExpression") key = undefined;
            break;
          }
          case "ArrowFunctionExpression":
            if (parent.body !== node) return false;
            node = parent;
            ran = true;
            break;
          case "Property":
            if (parent.value !== node) return false;
            key = propertyName(parent);
            if (key === undefined) return false;
            node = parent;
            break;
          case "ObjectExpression":
            // What comes after it may replace it.
            if (
              parent.properties
                .slice(parent.properties.indexOf(node) + 1)
                .some(
                  (after: Node) =>
                    after.type === "SpreadElement" ||
                    after.computed ||
                    propertyName(after) === key,
                )
            )
              return false;
            node = parent;
            break;
          case "ArrayExpression":
          case "SpreadElement":
            node = parent;
            break;
          case "MemberExpression": {
            if (parent.object !== node || parent.computed) return false;
            const name = parent.property.name;
            if (name === key) {
              node = parent;
              key = undefined;
              break;
            }
            const call = parent.parent;
            if (
              name !== "pipe" ||
              call.type !== "CallExpression" ||
              call.callee !== parent ||
              !call.arguments.every(needs)
            )
              return false;
            node = call;
            break;
          }
          case "CallExpression": {
            const defined = coreName(parent.callee);
            if (defined === "App")
              // One that a function makes may not be the app that the entry exports.
              return (
                runsWith(parent)?.type === "Program" &&
                (ran || PARTS.has(key ?? ""))
              );
            if (parent.callee === node) {
              node = parent;
              break;
            }
            const attached = definitionOf(parent);
            if (attached?.ownerNode)
              return (
                ran &&
                runsWith(parent)?.type === "Program" &&
                inApp(attached.ownerNode, seen)
              );
            if (defined || ofPackage(parent.callee)) {
              if (!ran && !PARTS.has(key ?? "")) return false;
            } else if (
              parent.callee.type === "MemberExpression" &&
              parent.callee.property.name === "pipe"
            ) {
              if (!parent.arguments.every(needs)) return false;
            } else if (!calls(parent, node, ran)) return false;
            node = parent;
            key = undefined;
            break;
          }
          case "VariableDeclarator":
            if (parent.id.type !== "Identifier") return false;
            return usedByApp(declaredBy(parent), seen, key, ran);
          case "PropertyDefinition":
            // Of a class declaration: a class body, then the class.
            if (!parent.static || !declaredBy(parent.parent.parent))
              return false;
            return usedByApp(
              declaredBy(parent.parent.parent),
              seen,
              parent.key.name,
              ran,
              true,
            );
          default:
            if (node.type !== "FunctionDeclaration") return false;
            return usedByApp(declaredBy(node), seen, key, ran);
        }
      }
    }

    /** Whether a call other than one of Brick needs its argument to succeed. */
    const calls = (call: Node, argument: Node, ran: boolean): boolean => {
      const [module, name] = effectFunction(call) ?? [];
      // A client's layer, such as `PgClient.layerConfig({ url })`.
      if (!module)
        return (
          call.callee.type === "MemberExpression" &&
          call.callee.property.name === "layerConfig"
        );
      // The methods of a service that the app is given.
      if (module === "Layer" && name === "succeed") return ran;
      if (!needs(call)) return false;
      // `Effect.all(effects, { mode })` may keep the failures.
      if (name === "all") return call.arguments.length === 1;
      // `Effect.as(effect, value)` runs the effect, and hands on the value as it is.
      if (name === "as")
        return call.arguments.length > 1 && call.arguments[0] === argument;
      // `Effect.fn("name")(body, ...pipeline)`
      if (name === "fn" || name === "fnUntraced")
        return (
          call.arguments[0] === argument && call.arguments.slice(1).every(needs)
        );
      return true;
    };

    /** The function around `node`, or the program, when it cannot succeed without reaching it. */
    const runsWith = (node: Node): Node | undefined => {
      for (let child = node; ; child = child.parent) {
        const parent = child.parent;
        if (isFunction(parent) || parent.type === "Program") return parent;
        if (
          MAYBE.has(parent.type) &&
          child !== parent.test &&
          child !== parent.discriminant &&
          child !== parent.left
        )
          return undefined;
        if (
          parent.type === "BlockStatement" &&
          parent.body
            .slice(0, parent.body.indexOf(child))
            .some(
              (before: Node) =>
                MAYBE.has(before.type) &&
                LEAVES.test(context.sourceCode.getText(before)),
            )
        )
          return undefined;
      }
    };

    const configs: { call: Node; name: string }[] = [];
    return {
      ImportDeclaration(node: Node) {
        const source: string = node.source.value;
        for (const { type, local, imported } of node.specifiers)
          if (source === "effect" && type === "ImportSpecifier")
            modules.set(local.name, imported.name);
          else if (source.startsWith("effect/"))
            modules.set(local.name, source.slice("effect/".length));
      },
      CallExpression(node: Node) {
        const [module, constructor] = effectFunction(node.callee) ?? [];
        const at = module === "Config" ? NAME_AT[constructor!] : undefined;
        const name = at === undefined ? at : stringValue(node.arguments[at]);
        if (!name || listed.includes(name)) return;
        // A schema of several values reads several variables, named after this one.
        if (
          constructor === "schema" &&
          !/^Schema\d*\.(?!.*(Struct|Class|Record|Array|Tuple|Union|optional|Option|Default))/s.test(
            context.sourceCode.getText(node.arguments[0]),
          )
        )
          return;
        configs.push({ call: node, name });
      },
      "Program:exit"() {
        // The app may get the value from its own provider, for one layer alone.
        if ([...modules.values()].includes("ConfigProvider")) return;
        for (const { call, name } of configs)
          if (needed(call, new Set()))
            context.report({ node: call, message: name });
      },
    };
  },
);
