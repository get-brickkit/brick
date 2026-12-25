import { isFunction, memberCall, type Node } from "./ast";

const TYPE_ARGUMENTS = ["typeArguments", "typeParameters"] as const;

/** The `return` statements of a function, without those of the functions inside it. */
function* returnsOf(node: Node): Generator<Node> {
  for (const [key, value] of Object.entries(node))
    if (key !== "parent")
      for (const child of (Array.isArray(value) ? value : [value]) as Node[])
        if (child?.type === "ReturnStatement") yield child;
        else if (typeof child?.type === "string" && !isFunction(child))
          yield* returnsOf(child);
}

const isResponseType = (type: Node) =>
  type?.type === "TSTypeReference" && type.typeName.name === "Response";

/**
 * Whether every result of `execute` is a `Response`, read from its source: such
 * an action answers it as it is, and cannot have an `output`. It says yes only
 * when it can see so, in one of two ways:
 *
 * - The return type of the function is `Effect.Effect<Response, ...>`, which the compiler checks.
 * - Each `return` gives a `Response` that is made there, or a variable of that type, or refuses the
 *   call (`return yield* new NotFound(...)`). It looks through the common functions of `Effect`.
 *
 * Anything else, such as a helper from another file, is a no.
 */
export function returnsResponse(execute: Node, scopeManager: Node): boolean {
  const scopes: Node[] = scopeManager?.scopes ?? [];
  // A file with a `Response` of its own may not mean the platform's.
  if (
    !isFunction(execute) ||
    execute.async ||
    scopes.some((scope) => scope.set.get("Response")?.defs.length)
  )
    return false;

  const result = execute.returnType?.typeAnnotation;
  if (result?.type === "TSTypeReference") {
    const name = result.typeName.right?.name ?? result.typeName.name;
    const types = TYPE_ARGUMENTS.map((key) => result[key]).find(Boolean);
    return name === "Effect" && isResponseType(types?.params[0]);
  }

  /** Whether the variable that `id` reads is a `Response`: by its type, or a constant made as one. */
  const holdsResponse = (id: Node): boolean => {
    const variable = scopes
      .flatMap((scope) => scope.references)
      .find((reference) => reference.identifier === id)?.resolved;
    const [definition, ...more] = variable?.defs ?? [];
    if (definition?.type !== "Variable" || more.length) return false;
    const { id: name, init } = definition.node;
    return (
      name.type === "Identifier" &&
      (isResponseType(name.typeAnnotation?.typeAnnotation) ||
        (definition.parent.kind === "const" && isMade(init)))
    );
  };

  /** `new Response(...)`, or `Response.json(...)` and the like. */
  function isMade(node: Node): boolean {
    if (node?.type === "NewExpression") return node.callee.name === "Response";
    const call = memberCall(node);
    return (
      call?.object === "Response" &&
      ["json", "redirect", "error"].includes(call.property)
    );
  }

  const isResponse = (node: Node): boolean =>
    node?.type === "ConditionalExpression"
      ? isResponse(node.consequent) && isResponse(node.alternate)
      : node?.type === "YieldExpression"
        ? node.delegate && givesResponse(node.argument)
        : node?.type === "Identifier"
          ? holdsResponse(node)
          : isMade(node);

  /** An expression for an Effect that succeeds with a `Response`. */
  function givesResponse(node: Node): boolean {
    if (node?.type === "ConditionalExpression")
      return givesResponse(node.consequent) && givesResponse(node.alternate);
    if (node?.type !== "CallExpression") return false;
    const last = node.arguments.at(-1);
    const call = memberCall(node);
    // The last step of a pipe decides its result.
    if (node.callee.property?.name === "pipe") return givesResponse(last);
    if (call?.object !== "Effect") return false;
    if (call.property === "succeed") return isResponse(last);
    // An async function gives a promise, which only this one waits for.
    if (last?.async && call.property !== "promise") return false;
    if (["gen", "map", "promise", "sync"].includes(call.property))
      return answers(last, isResponse);
    return (
      ["andThen", "flatMap", "suspend"].includes(call.property) &&
      answers(last, givesResponse)
    );
  }

  /** `Effect.fail(...)`, an Effect that ends the call with an error. */
  const fails = (node: Node): boolean => {
    const call = memberCall(node);
    return call?.object === "Effect" && ["die", "fail"].includes(call.property);
  };

  /** Where a value is returned, only a `yield*` ends the call: `yield* new NotFound(...)`, `yield* Effect.fail(...)`. */
  const refuses = (node: Node): boolean =>
    node?.type === "YieldExpression" &&
    node.delegate &&
    (node.argument.type === "NewExpression" || fails(node.argument));

  function answers(fn: Node, gives: (node: Node) => boolean): boolean {
    if (!isFunction(fn)) return false;
    if (fn.body.type !== "BlockStatement") return gives(fn.body);
    // A body that does not end in a `return` may answer nothing.
    if (fn.body.body.at(-1)?.type !== "ReturnStatement") return false;
    const results = [...returnsOf(fn.body)].map((node) => node.argument);
    return (
      results.some(gives) &&
      results.every(
        (node) =>
          gives(node) || (gives === givesResponse ? fails : refuses)(node),
      )
    );
  }

  return answers(execute, execute.generator ? isResponse : givesResponse);
}
