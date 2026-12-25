import { isFunction, memberCall, type Node } from "./ast";

const TYPE_ARGUMENTS = ["typeArguments", "typeParameters"] as const;

/** Every node at or below `node`. */
function* nodesIn(node: Node): Generator<Node> {
  yield node;
  for (const [key, value] of Object.entries(node))
    if (key !== "parent")
      for (const child of Array.isArray(value) ? value : [value])
        if (typeof child?.type === "string") yield* nodesIn(child);
}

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

/** Whether `program` has a `Response` of its own, so the name is not the platform's. */
const ownResponse = (program: Node) =>
  program.body.some((statement: Node) => {
    const declared = statement.declaration ?? statement;
    return [
      declared.id,
      ...(statement.type === "ImportDeclaration"
        ? statement.specifiers.map((specifier: Node) => specifier.local)
        : []),
      ...(declared.declarations ?? []).map((declarator: Node) => declarator.id),
    ].some((id) => id?.name === "Response");
  });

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
export function returnsResponse(execute: Node, program: Node): boolean {
  if (!isFunction(execute) || ownResponse(program)) return false;

  const result = execute.returnType?.typeAnnotation;
  if (result?.type === "TSTypeReference") {
    const name = result.typeName.right?.name ?? result.typeName.name;
    const types = TYPE_ARGUMENTS.map((key) => result[key]).find(Boolean);
    return name === "Effect" && isResponseType(types?.params[0]);
  }

  /** The variables of `execute` that hold a `Response`, and every other name it binds. */
  const responses = new Set<string>();
  const others = new Set<string>();
  for (const node of nodesIn(execute)) {
    if (isFunction(node))
      for (const param of node.params)
        for (const inner of nodesIn(param))
          if (inner.type === "Identifier") others.add(inner.name);
    if (node.type !== "VariableDeclaration") continue;
    for (const { id, init } of node.declarations)
      if (
        id.type === "Identifier" &&
        (isResponseType(id.typeAnnotation?.typeAnnotation) ||
          (node.kind === "const" && isMade(init)))
      )
        responses.add(id.name);
      else
        for (const inner of nodesIn(id))
          if (inner.type === "Identifier") others.add(inner.name);
  }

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
          ? responses.has(node.name) && !others.has(node.name)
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
    if (["gen", "map", "promise", "sync"].includes(call.property))
      return answers(last, isResponse);
    return (
      ["andThen", "flatMap", "suspend"].includes(call.property) &&
      answers(last, givesResponse)
    );
  }

  /** `yield* new NotFound(...)` and `Effect.fail(...)`: they end the call with an error. */
  const refuses = (node: Node): boolean => {
    if (node?.type === "YieldExpression")
      return (
        node.delegate &&
        (node.argument.type === "NewExpression" || refuses(node.argument))
      );
    const call = memberCall(node);
    return call?.object === "Effect" && ["die", "fail"].includes(call.property);
  };

  function answers(fn: Node, gives: (node: Node) => boolean): boolean {
    if (!isFunction(fn)) return false;
    if (fn.body.type !== "BlockStatement") return gives(fn.body);
    // A body that does not end in a `return` may answer nothing.
    if (fn.body.body.at(-1)?.type !== "ReturnStatement") return false;
    const results = [...returnsOf(fn.body)].map((node) => node.argument);
    return (
      results.some(gives) &&
      results.every((node) => gives(node) || refuses(node))
    );
  }

  return answers(execute, execute.generator ? isResponse : givesResponse);
}
