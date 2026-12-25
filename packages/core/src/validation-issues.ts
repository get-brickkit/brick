import { Schema, SchemaAST, SchemaIssue } from "effect";
import type { ValidationIssue } from "./errors";

type Issue = SchemaIssue.Issue;
type Ast = SchemaAST.AST;
/** `ignoreNested`: extra keys below the root are no issue. `rootOnly`: report the root's extra keys and nothing else. */
export type ExtraKeys = "ignoreNested" | "rootOnly";
type Sink = {
  input: unknown;
  extras?: ExtraKeys;
  items: Array<{ path: ReadonlyArray<PropertyKey>; message: string }>;
};

const stock = SchemaIssue.makeFormatterStandardSchemaV1();

/** The message Effect would give a leaf or a filter, for what 0.16 had no wording for. */
const stockMessage = (issue: Issue) =>
  stock(issue).issues[0]?.message ?? "Expected a valid value";

const hasCheck = (ast: Ast, expected: string) =>
  ast.checks?.some((check) => check.annotations?.expected === expected) ??
  false;

const unit = (ast: Ast | undefined) =>
  ast?._tag === "Number" && hasCheck(ast, "an integer") ? "integer" : "number";

/** The message of a value of the wrong type, as 0.16 worded it; `undefined` for a type 0.16 had no wording for. */
function typeMessage(ast: Ast): string | undefined {
  switch (ast._tag) {
    case "String":
      return "Expected string";
    case "Number":
      return `Expected ${unit(ast)}`;
    case "Boolean":
      return "Expected boolean";
    case "Arrays":
      return ast.rest.length === 0 ? "Expected tuple" : "Expected array";
    case "Objects":
      return "Expected object";
    case "Null":
      return "Expected null";
    case "Undefined":
      return "Expected undefined";
    case "Literal":
      return `Expected ${typeof ast.literal === "string" ? `'${ast.literal}'` : String(ast.literal)}`;
    case "Union": {
      // `Schema.optional(X)` is `X | undefined`: 0.16's optional property just said what X is.
      const rest = ast.types.filter((type) => type._tag !== "Undefined");
      return rest.length === 1 && ast.types.length === 2
        ? typeMessage(rest[0]!)
        : "Expected union value";
    }
    default:
      return undefined;
  }
}

const bound = (word: string, orEqual: boolean) =>
  `${word}${orEqual ? " or equal to" : " than"}`;

/** The message of a failed check, as 0.16 worded it; `undefined` for a check 0.16 had no wording for. */
function checkMessage(
  issue: SchemaIssue.Filter,
  parent: Ast | undefined,
): string | undefined {
  const custom = SchemaIssue.defaultCheckHook(issue);
  if (custom !== undefined) return custom;
  const expected = expectedOf(issue);
  if (typeof expected !== "string") return undefined;
  const kind = parent?._tag;
  let match = /^a value with a length of at (least|most) (\d+)$/.exec(expected);
  if (match) {
    const cmp = bound(match[1] === "least" ? "greater" : "less", true);
    if (kind === "String") return `Expected string length ${cmp} ${match[2]}`;
    if (kind === "Arrays")
      return `Expected array length to be ${cmp} ${match[2]}`;
    return undefined;
  }
  if (kind === "Number") {
    match = /^a value (greater|less) than( or equal to)? (.+)$/.exec(expected);
    if (match)
      return `Expected ${unit(parent)} to be ${bound(match[1]!, Boolean(match[2]))} ${match[3]}`;
    match = /^a value that is a multiple of (.+)$/.exec(expected);
    if (match)
      return `Expected ${unit(parent)} to be a multiple of ${match[1]}`;
    if (expected === "an integer") return "Expected integer";
  }
  if (kind === "String") {
    match = /^a string matching the RegExp (.+)$/.exec(expected);
    if (match) return `Expected string to match '${match[1]}'`;
    if (expected === "a UUID") return "Expected string to match 'uuid' format";
  }
  if (kind === "Arrays" && expected === "an array with unique items")
    return "Expected array elements to be unique";
  return undefined;
}

const notUndefined = (issue: Issue) =>
  !(issue._tag === "InvalidType" && issue.ast._tag === "Undefined");

const isMissing = (issue: Issue) =>
  issue._tag === "Pointer" && issue.issue._tag === "MissingKey";
const isExtra = (issue: Issue) =>
  issue._tag === "Pointer" && issue.issue._tag === "UnexpectedKey";

const onlyExtraKeys = (issue: Issue): boolean => {
  switch (issue._tag) {
    case "UnexpectedKey":
      return true;
    case "Pointer":
    case "Filter":
    case "Encoding":
      return onlyExtraKeys(issue.issue);
    case "Composite":
      return issue.issues.length > 0 && issue.issues.every(onlyExtraKeys);
    default:
      return false;
  }
};

const expectedOf = (issue: Issue) =>
  issue._tag === "Filter" ? issue.filter.annotations?.expected : undefined;

const filtersOf = (
  checks: ReadonlyArray<SchemaAST.Check<any>>,
): ReadonlyArray<SchemaAST.Filter<any>> =>
  checks.flatMap((check) =>
    check._tag === "FilterGroup" ? filtersOf(check.checks) : [check],
  );

const valueAt = (input: unknown, path: ReadonlyArray<PropertyKey>) =>
  path.reduce<any>((value, key) => value?.[key], input);

/**
 * The children of a Composite issue on a number or an array, in TypeBox's order.
 * TypeBox stops at a failed integer check; Effect also reports the bounds.
 * Effect skips an array's own checks once an item fails; TypeBox reports the
 * lengths first and uniqueness last.
 */
function childrenOf(
  issue: SchemaIssue.Composite,
  path: ReadonlyArray<PropertyKey>,
  input: unknown,
): ReadonlyArray<Issue> {
  const { ast } = issue;
  if (ast._tag === "Number") {
    const integer = issue.issues.filter(
      (child) => expectedOf(child) === "an integer",
    );
    return integer.length ? integer : issue.issues;
  }
  const value = valueAt(input, path);
  if (
    ast._tag !== "Arrays" ||
    !Array.isArray(value) ||
    issue.issues.some((child) => child._tag === "Filter")
  )
    return issue.issues;
  // Only the checks 0.16 had a word for: a custom filter was written for decoded items, not these raw ones.
  const known = (check: any) =>
    /^a value with a length of at (least|most) \d+$|^an array with unique items$/.test(
      check.annotations?.expected,
    );
  const failed = filtersOf(ast.checks ?? [])
    .filter(known)
    .flatMap((check) => {
      const found = check.run(value, ast, { errors: "all" });
      return found ? [new SchemaIssue.Filter(check, found, value, {})] : [];
    });
  const unique = (child: Issue) =>
    expectedOf(child) === "an array with unique items";
  return [
    ...failed.filter((child) => !unique(child)),
    ...issue.issues,
    ...failed.filter(unique),
  ];
}

function collect(
  issue: Issue,
  path: ReadonlyArray<PropertyKey>,
  parent: Ast | undefined,
  override: string | undefined,
  out: Sink,
): void {
  const add = (message: string): void => {
    out.items.push({ path, message });
  };
  switch (issue._tag) {
    case "Filter":
      return collect(
        issue.issue,
        path,
        parent,
        override ?? checkMessage(issue, parent) ?? stockMessage(issue),
        out,
      );
    case "Encoding": {
      // A JSON string where a number or boolean belongs fails here, before any check on it.
      const message =
        (issue.ast._tag === "Number" || issue.ast._tag === "Boolean") &&
        typeof issue.ast.annotations?.message !== "string"
          ? typeMessage(issue.ast)
          : undefined;
      if (message !== undefined) return add(override ?? message);
      return collect(issue.issue, path, parent, override, out);
    }
    case "Pointer":
      return collect(
        issue.issue,
        [...path, ...issue.path],
        parent,
        override,
        out,
      );
    case "Composite": {
      if (issue.ast._tag !== "Objects") {
        const { ast } = issue;
        const value = valueAt(out.input, path);
        // TypeBox words any tuple of the wrong length as one issue at the tuple, and checks nothing inside it.
        if (
          ast._tag === "Arrays" &&
          ast.rest.length === 0 &&
          Array.isArray(value) &&
          value.length !== ast.elements.length
        )
          return add(
            override ??
              `Expected tuple to have ${ast.elements.length} elements`,
          );
        for (const child of childrenOf(issue, path, out.input))
          collect(child, path, ast, override, out);
        return;
      }
      if (out.extras === "rootOnly") {
        if (path.length === 0)
          for (const child of issue.issues.filter(isExtra))
            collect(child, path, issue.ast, override, out);
        return;
      }
      // TypeBox lists an object's absent keys first, then its extra keys, then the keys' own failures.
      const missing = issue.issues.filter(isMissing);
      const extra = issue.issues.filter(isExtra);
      for (const child of missing)
        collect(child, path, issue.ast, override, out);
      if (out.extras !== "ignoreNested" || path.length === 0)
        for (const child of extra)
          collect(child, path, issue.ast, override, out);
      for (const child of issue.issues)
        if (!missing.includes(child) && !extra.includes(child))
          collect(child, path, issue.ast, override, out);
      return;
    }
    case "AnyOf": {
      const failedOnlyOnExtraKeys = issue.issues.some(onlyExtraKeys);
      if (out.extras === "ignoreNested" && failedOnlyOnExtraKeys) return;
      if (override !== undefined) return add(override);
      if (typeof issue.ast.annotations?.message === "string")
        return add(stockMessage(issue));
      // Only `X | undefined` (an optional property) reports what is wrong inside X; 0.16 worded every other union "Expected union value".
      const { types } = issue.ast;
      if (
        types.length === 2 &&
        types.some((type) => type._tag === "Undefined")
      ) {
        const issues = issue.issues.filter(notUndefined);
        if (issues.length)
          return issues.forEach((child) =>
            collect(child, path, parent, override, out),
          );
      }
      return add(typeMessage(issue.ast) ?? stockMessage(issue));
    }
    case "InvalidType":
      return add(
        override ??
          (typeof issue.ast.annotations?.message === "string"
            ? undefined
            : typeMessage(issue.ast)) ??
          stockMessage(issue),
      );
    case "MissingKey":
      return add(
        override ??
          (typeof issue.annotations?.messageMissingKey === "string"
            ? stockMessage(issue)
            : "Expected required property"),
      );
    case "UnexpectedKey":
      return add(
        override ??
          (typeof issue.ast.annotations?.messageUnexpectedKey === "string"
            ? stockMessage(issue)
            : "Unexpected property"),
      );
    default:
      return add(override ?? stockMessage(issue));
  }
}

const pointer = (path: ReadonlyArray<PropertyKey>) =>
  path
    .map((key) => `/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`)
    .join("");

/**
 * The `{ path, message }` items of a schema failure, worded as 0.16
 * worded TypeBox's: a missing key is "Expected required property" (one issue,
 * not TypeBox's second one for the absent value's type), an extra key is "Unexpected property", and string,
 * number and array bounds, patterns, literals and unions use TypeBox's text.
 * Paths are JSON pointers. A custom `message` annotation or check message wins, as written; a check or schema 0.16 had no wording for
 * keeps Effect's own text.
 */
export function issuesOf(
  error: Schema.SchemaError,
  input?: unknown,
  options?: { readonly extras?: ExtraKeys },
): ValidationIssue[] {
  const out: Sink = { input, items: [], ...options };
  collect(error.issue, [], undefined, undefined, out);
  return out.items.map(({ path, message }) => ({
    path: pointer(path),
    message,
  }));
}

const MAX_LOGGED = 5;

const isAbsent = (ast: Ast) => ast._tag === "Undefined" || ast._tag === "Null";

/**
 * What a failed check found, as text for a log: at most five fields, each with
 * the type it should have. It names only the fields that the schema declares:
 * a record's key is written `<key>`. A custom check or message is not repeated.
 */
export function issuesForLog(error: Schema.SchemaError): string {
  const found = new Set<string>();
  const visit = (issue: Issue, path: string, parent?: Ast): void => {
    const add = (message: string | undefined) =>
      void found.add(
        `${path && `${path}: `}${message ?? "Expected another type"}`,
      );
    switch (issue._tag) {
      case "Pointer": {
        let ast = parent;
        for (const key of issue.path) {
          const declared =
            ast?._tag === "Arrays"
              ? typeof key === "number"
              : ast?._tag === "Objects" &&
                ast.propertySignatures.some(({ name }) => name === key);
          path += declared ? pointer([key]) : "/<key>";
          // Only the first key belongs to `parent`; the parser writes one key for each pointer.
          ast = undefined;
        }
        return visit(issue.issue, path);
      }
      case "Composite":
        for (const child of issue.issues) visit(child, path, issue.ast);
        return;
      case "AnyOf": {
        // An optional or nullable field says what is wrong inside its type; any other union is named as one.
        const inner = issue.issues.filter(
          (child) => !("ast" in child && isAbsent(child.ast)),
        );
        if (
          inner.length &&
          issue.ast.types.length === 2 &&
          issue.ast.types.some(isAbsent)
        )
          return inner.forEach((child) => visit(child, path));
        return add(typeMessage(issue.ast));
      }
      case "Encoding":
        return issue.ast._tag === "Number" || issue.ast._tag === "Boolean"
          ? add(typeMessage(issue.ast))
          : visit(issue.issue, path);
      case "InvalidType":
        return add(typeMessage(issue.ast));
      case "MissingKey":
        return add("Expected required property");
      case "UnexpectedKey":
        return add("Unexpected property");
      default:
        // A filter's own issue may hold any path and text.
        return add("Failed a check");
    }
  };
  visit(error.issue, "");
  const lines = [...found];
  const more = lines.length - MAX_LOGGED;
  return `${lines.slice(0, MAX_LOGGED).join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}
