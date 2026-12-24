import { Schema } from "effect";
import {
  type Column,
  type SQL,
  and,
  or,
  eq,
  ne,
  gt,
  gte,
  lt,
  lte,
  inArray,
  notInArray,
  between,
  isNull,
  isNotNull,
  sql,
} from "drizzle-orm";
import type { AnySchema } from "../action";
import type { Statement } from "./statement";
import {
  UNFILTERABLE_TYPES,
  databaseValue,
  invalid,
  isSortable,
  kindOf,
  withoutNull,
} from "./codec";
import type { Fields, FilterOperator } from "./types";

type Operator = {
  /** What a leaf's `value` holds. */
  operand: "none" | "one" | "list" | "pair";
  /** Needs a column whose values sort. */
  ordered?: true;
  /** Needs a string column. */
  text?: true;
  /** The condition, given a function that stores one value for the column. */
  build: (column: Column, value: any, bind: (value: unknown) => any) => SQL;
};
const like = (column: Column, pattern: string, bind: (value: unknown) => any) =>
  sql`${column} LIKE ${bind(pattern)} ESCAPE '\\'`;
const escape = (value: unknown) => String(value).replace(/[\\%_]/g, "\\$&");

/** Every filter operator: the `FilterOperator` type, validation and SQL all come from here. */
export const OPERATORS = {
  eq: { operand: "one", build: (c, v, bind) => eq(c, bind(v)) },
  ne: { operand: "one", build: (c, v, bind) => ne(c, bind(v)) },
  in: { operand: "list", build: (c, v, bind) => inArray(c, v.map(bind)) },
  notIn: {
    operand: "list",
    build: (c, v, bind) => notInArray(c, v.map(bind)),
  },
  gt: { operand: "one", ordered: true, build: (c, v, bind) => gt(c, bind(v)) },
  gte: {
    operand: "one",
    ordered: true,
    build: (c, v, bind) => gte(c, bind(v)),
  },
  lt: { operand: "one", ordered: true, build: (c, v, bind) => lt(c, bind(v)) },
  lte: {
    operand: "one",
    ordered: true,
    build: (c, v, bind) => lte(c, bind(v)),
  },
  between: {
    operand: "pair",
    ordered: true,
    build: (c, v, bind) => between(c, bind(v[0]), bind(v[1])),
  },
  contains: {
    operand: "one",
    text: true,
    build: (c, v, bind) => like(c, `%${escape(v)}%`, bind),
  },
  startsWith: {
    operand: "one",
    text: true,
    build: (c, v, bind) => like(c, `${escape(v)}%`, bind),
  },
  endsWith: {
    operand: "one",
    text: true,
    build: (c, v, bind) => like(c, `%${escape(v)}`, bind),
  },
  isNull: { operand: "none", build: (c) => isNull(c) },
  isNotNull: { operand: "none", build: (c) => isNotNull(c) },
} as const satisfies Record<string, Operator>;
const operator = (name: string): Operator | undefined =>
  Object.hasOwn(OPERATORS, name)
    ? OPERATORS[name as FilterOperator]
    : undefined;

/** Whether the database has LIKE for the column: Postgres has it for text types only. */
const hasLike = (column: Column): boolean =>
  kindOf(column) === "string" &&
  (!column.columnType.startsWith("Pg") ||
    ["PgText", "PgVarchar", "PgChar"].includes(column.columnType));

export function checkFilters(
  key: string,
  column: Column,
  operators: readonly string[],
): void {
  for (const name of operators) {
    const op = operator(name);
    if (!op) throw new Error(`Unknown filter operator '${name}'`);
    if (op.text && !hasLike(column))
      throw new Error(
        `Text filter '${name}' requires a string column '${key}'`,
      );
    if (op.ordered && (!isSortable(column) || kindOf(column) === "boolean"))
      throw new Error(`Ordered filter '${name}' is unsupported for '${key}'`);
    if (op.operand !== "none" && UNFILTERABLE_TYPES.has(kindOf(column)))
      throw new Error(`Filter '${name}' is unsupported for '${key}'`);
  }
}

/** The filter AST of a resource: a leaf per allowed field and operator, combined with `and` and `or`. */
export function whereSchema(
  resourceName: string,
  fields: Fields,
  schemas: Record<string, AnySchema>,
): AnySchema {
  const leaves: AnySchema[] = [];
  for (const [field, policy] of Object.entries(fields)) {
    const operators = policy.filter ?? [];
    if (!operators.length) continue;
    if (field === "and" || field === "or")
      throw new Error(
        `CRUD filter field '${field}' on '${resourceName}' collides with the '${field}' branch`,
      );
    const value = withoutNull(schemas[field]!);
    const operands: Record<Operator["operand"], Schema.Struct.Fields> = {
      none: {},
      one: { value },
      list: {
        value: Schema.Array(value).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(1000),
        ),
      },
      pair: { value: Schema.Tuple([value, value]) },
    };
    for (const op of operators)
      leaves.push(
        Schema.Struct({
          field: Schema.Literal(field),
          op: Schema.Literal(op),
          ...operands[OPERATORS[op].operand],
        }),
      );
  }
  if (!leaves.length) return Schema.Never;
  const branch = (key: "and" | "or") =>
    Schema.Struct({
      [key]: Schema.Array(Schema.suspend((): AnySchema => where)).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(50),
      ),
    });
  const where: AnySchema = Schema.Union([
    ...leaves,
    branch("and"),
    branch("or"),
  ]).annotate({ identifier: `Where:${resourceName}` });
  return where;
}

export const MAX_WHERE_DEPTH = 20;

/**
 * Whether the raw `where` of an input nests `and` and `or` past the bound. It
 * walks iteratively, so it can run before the input is decoded: decoding
 * recurses, and a deep enough filter would overflow the stack.
 */
export function whereDepthExceeded(input: unknown): boolean {
  const root =
    input && typeof input === "object"
      ? (input as { where?: unknown }).where
      : undefined;
  if (!root || typeof root !== "object") return false;
  const stack: { node: unknown; depth: number }[] = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > MAX_WHERE_DEPTH) return true;
    // The decoder rejects anything that is not a filter object.
    if (!node || typeof node !== "object") continue;
    const record = node as Record<string, unknown>;
    for (const key of ["and", "or"] as const) {
      const children = record[key];
      if (Array.isArray(children))
        for (const child of children)
          stack.push({ node: child, depth: depth + 1 });
    }
  }
  return false;
}

/** The SQL for a validated `where`, its values bound and its shape recorded on `query`. */
export function condition(
  node: any,
  columns: Record<string, Column>,
  query: Pick<Statement, "bind" | "shape">,
): SQL {
  if (node.and) {
    query.shape.push("and", node.and.length);
    return and(...node.and.map((n: any) => condition(n, columns, query)))!;
  }
  if (node.or) {
    query.shape.push("or", node.or.length);
    return or(...node.or.map((n: any) => condition(n, columns, query)))!;
  }
  const column = columns[node.field]!;
  query.shape.push(node.field, node.op);
  const op = operator(node.op);
  if (!op) return invalid("Unknown filter operator");
  if (op.operand === "list") query.shape.push(node.value.length);
  return op.build(column, node.value, (value) =>
    query.bind(databaseValue(column, value), column),
  );
}
